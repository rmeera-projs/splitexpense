const request = require("supertest");
const app = require("../../src/app");
const prisma = require("../../src/config/prisma");
const { cleanupExpiredDemoAccounts, MAX_AGE_MS } = require("../../src/services/demoSeedService");
const { signUp, createGroup } = require("./helpers");

// Real Postgres is the point here, not the mocked layer: creation spans a
// User/Group/Expense/ExpenseSplit/Settlement transaction, and cleanup has to
// delete across those same tables in an order that satisfies real foreign
// keys (Group.owner, Expense.payer, ExpenseSplit.user and Settlement.from/to
// are Restrict, not Cascade - only GroupMember cascades). A mocked Prisma
// can assert the calls happen in the right order; it can't prove the order
// is actually the one Postgres requires.
describe("POST /api/auth/demo", () => {
  test("logs the visitor straight into a seeded, unverified sandbox", async () => {
    const res = await request(app).post("/api/auth/demo").send();

    expect(res.status).toBe(201);
    expect(res.body.user.emailVerified).toBe(false);
    const setCookie = (res.headers["set-cookie"] || []).find((c) => c.startsWith("session="));
    expect(setCookie).toBeDefined();

    const me = await prisma.user.findUnique({ where: { id: res.body.user.id } });
    expect(me.isDemo).toBe(true);
    expect(me.emailVerifiedAt).toBeNull();

    const group = await prisma.group.findFirst({
      where: { createdBy: me.id },
      include: { members: true, expenses: { include: { splits: true } }, settlements: true },
    });
    expect(group.isDemo).toBe(true);
    expect(group.members).toHaveLength(3);
    expect(group.expenses.length).toBeGreaterThan(0);
    expect(group.settlements).toHaveLength(1);

    // The invariant createExpense itself enforces on a real request - a
    // seeded account is not exempt from it.
    for (const expense of group.expenses) {
      const splitTotal = expense.splits.reduce((sum, s) => sum + s.amountOwed, 0);
      expect(splitTotal).toBe(expense.amount);
    }
  });

  test("the co-members are real, isolated accounts - not shared with another sandbox", async () => {
    const first = await request(app).post("/api/auth/demo").send();
    const second = await request(app).post("/api/auth/demo").send();

    const firstGroup = await prisma.group.findFirst({
      where: { createdBy: first.body.user.id },
      include: { members: true },
    });
    const secondGroup = await prisma.group.findFirst({
      where: { createdBy: second.body.user.id },
      include: { members: true },
    });

    const firstMemberIds = firstGroup.members.map((m) => m.userId).sort();
    const secondMemberIds = secondGroup.members.map((m) => m.userId).sort();
    expect(firstMemberIds).not.toEqual(secondMemberIds);
  });

  test("can be exercised through the real login form's balances view", async () => {
    // Not literally logging in with a password (there is none to know) -
    // this proves the session the endpoint sets is a genuine one that the
    // rest of the authenticated API accepts, the same as any other cookie.
    const res = await request(app).post("/api/auth/demo").send();
    const cookie = (res.headers["set-cookie"] || []).find((c) => c.startsWith("session=")).split(";")[0];

    const balances = await request(app).get("/api/users/me/balances").set("Cookie", cookie);

    expect(balances.status).toBe(200);
    expect(balances.body.people.length).toBeGreaterThan(0);
  });
});

describe("GET /api/admin/stats excludes demo data", () => {
  test("a demo sandbox does not inflate totals, recent lists, or the expense/settlement counts", async () => {
    const admin = await signUp({ name: "Admin" });
    await prisma.user.update({ where: { id: admin.id }, data: { isAdmin: true } });

    const baseline = await request(app).get("/api/admin/stats").set(admin.auth);
    expect(baseline.status).toBe(200);

    await request(app).post("/api/auth/demo").send();

    const after = await request(app).get("/api/admin/stats").set(admin.auth);

    // The demo sandbox creates 3 users, 1 group, 5 expenses and 1
    // settlement - none of it should show up here.
    expect(after.body.totals.users).toBe(baseline.body.totals.users);
    expect(after.body.totals.groups).toBe(baseline.body.totals.groups);
    expect(after.body.totals.expenses).toBe(baseline.body.totals.expenses);
    expect(after.body.totals.settlements).toBe(baseline.body.totals.settlements);
    expect(after.body.totalExpenseAmount).toBe(baseline.body.totalExpenseAmount);
    expect(after.body.recentGroups.some((g) => g.name === "Ski Trip")).toBe(false);
    expect(after.body.recentUsers.some((u) => u.name === "Demo User")).toBe(false);
  });
});

describe("cleanupExpiredDemoAccounts", () => {
  async function backdate(userId, groupId, age) {
    const createdAt = new Date(Date.now() - age);
    await prisma.user.update({ where: { id: userId }, data: { createdAt } });
    await prisma.group.update({ where: { id: groupId }, data: { createdAt } });
  }

  async function demoSandbox() {
    const res = await request(app).post("/api/auth/demo").send();
    const user = await prisma.user.findUnique({ where: { id: res.body.user.id } });
    const group = await prisma.group.findFirst({ where: { createdBy: user.id } });
    return { user, group };
  }

  test("deletes an expired sandbox - group, members, expenses, splits and settlement - without a foreign-key error", async () => {
    const { user, group } = await demoSandbox();
    await backdate(user.id, group.id, MAX_AGE_MS + 60000);

    await expect(cleanupExpiredDemoAccounts()).resolves.not.toThrow();

    expect(await prisma.user.findUnique({ where: { id: user.id } })).toBeNull();
    expect(await prisma.group.findUnique({ where: { id: group.id } })).toBeNull();
    expect(await prisma.expense.findMany({ where: { groupId: group.id } })).toHaveLength(0);
    expect(await prisma.groupMember.findMany({ where: { groupId: group.id } })).toHaveLength(0);
  });

  test("leaves a sandbox that isn't old enough yet", async () => {
    const { user, group } = await demoSandbox();
    await backdate(user.id, group.id, MAX_AGE_MS - 60000);

    await cleanupExpiredDemoAccounts();

    expect(await prisma.user.findUnique({ where: { id: user.id } })).not.toBeNull();
    expect(await prisma.group.findUnique({ where: { id: group.id } })).not.toBeNull();
  });

  test("never touches a real account, however old", async () => {
    const real = await signUp({ name: "Real Person" });
    const realGroup = await createGroup(real, { name: "Real Group" });
    await prisma.user.update({
      where: { id: real.id },
      data: { createdAt: new Date(Date.now() - MAX_AGE_MS - 60000) },
    });
    await prisma.group.update({
      where: { id: realGroup.id },
      data: { createdAt: new Date(Date.now() - MAX_AGE_MS - 60000) },
    });

    await cleanupExpiredDemoAccounts();

    expect(await prisma.user.findUnique({ where: { id: real.id } })).not.toBeNull();
    expect(await prisma.group.findUnique({ where: { id: realGroup.id } })).not.toBeNull();
  });

  // The production failure. A visitor used the dashboard's own "Create" box,
  // which made an ordinary-looking group owned by a throwaway account. When
  // that account expired, the sweep skipped the group, deleting its owner hit
  // the Group.owner foreign key, and every later visitor got a 500 because
  // cleanup runs first on each request.
  test("a demo visitor's own group no longer survives the sandbox or blocks the next visitor", async () => {
    const res = await request(app).post("/api/auth/demo").send();
    const cookie = (res.headers["set-cookie"] || []).find((c) => c.startsWith("session=")).split(";")[0];
    const me = await prisma.user.findUnique({ where: { id: res.body.user.id } });

    const created = await request(app)
      .post("/api/groups")
      .set("Cookie", cookie)
      .send({ name: "My own group", memberIdentifiers: [] });
    expect(created.status).toBe(201);

    // New groups from a demo visitor inherit the flag...
    const mine = await prisma.group.findUnique({ where: { id: created.body.id } });
    expect(mine.isDemo).toBe(true);

    await prisma.user.update({ where: { id: me.id }, data: { createdAt: new Date(Date.now() - MAX_AGE_MS - 60000) } });
    await prisma.group.updateMany({
      where: { createdBy: me.id },
      data: { createdAt: new Date(Date.now() - MAX_AGE_MS - 60000) },
    });

    // ...and the next visitor is served, with the old sandbox gone.
    const next = await request(app).post("/api/auth/demo").send();
    expect(next.status).toBe(201);
    expect(await prisma.user.findUnique({ where: { id: me.id } })).toBeNull();
    expect(await prisma.group.findUnique({ where: { id: created.body.id } })).toBeNull();
  });

  // Rows already in production were made before createGroup copied the flag:
  // an unflagged group owned by a demo user. Cleanup has to clear those too.
  test("clears a legacy unflagged group owned by an expired demo user", async () => {
    const { user, group } = await demoSandbox();
    const old = new Date(Date.now() - MAX_AGE_MS - 60000);
    await prisma.user.update({ where: { id: user.id }, data: { createdAt: old } });
    await prisma.group.update({ where: { id: group.id }, data: { createdAt: old } });
    const legacy = await prisma.group.create({
      data: { name: "Legacy", createdBy: user.id, isDemo: false, members: { create: [{ userId: user.id }] } },
    });

    await expect(cleanupExpiredDemoAccounts()).resolves.not.toThrow();

    expect(await prisma.group.findUnique({ where: { id: legacy.id } })).toBeNull();
    expect(await prisma.user.findUnique({ where: { id: user.id } })).toBeNull();
  });

  // A real person added a demo account to their own group. Deleting it would
  // mean deleting rows in a real group, so it is left alone - without throwing
  // and without costing the next visitor their demo.
  test("leaves a demo account that a real group still references, and keeps serving the demo", async () => {
    const { user, group } = await demoSandbox();
    const old = new Date(Date.now() - MAX_AGE_MS - 60000);
    await prisma.user.update({ where: { id: user.id }, data: { createdAt: old } });
    await prisma.group.update({ where: { id: group.id }, data: { createdAt: old } });

    const real = await signUp({ name: "Real Owner" });
    const realGroup = await createGroup(real, { name: "Real Group", memberIdentifiers: [] });
    await prisma.groupMember.create({ data: { groupId: realGroup.id, userId: user.id } });
    await prisma.expense.create({
      data: {
        groupId: realGroup.id,
        paidBy: user.id,
        amount: 1000,
        description: "Paid by a demo account",
        splits: { create: [{ userId: real.id, amountOwed: 1000 }] },
      },
    });

    await expect(cleanupExpiredDemoAccounts()).resolves.not.toThrow();

    expect(await prisma.user.findUnique({ where: { id: user.id } })).not.toBeNull();
    expect(await prisma.group.findUnique({ where: { id: realGroup.id } })).not.toBeNull();

    const next = await request(app).post("/api/auth/demo").send();
    expect(next.status).toBe(201);
  });

  test("the demo endpoint itself sweeps up an expired sandbox from an earlier visit", async () => {
    const { user, group } = await demoSandbox();
    await backdate(user.id, group.id, MAX_AGE_MS + 60000);

    await request(app).post("/api/auth/demo").send();

    expect(await prisma.user.findUnique({ where: { id: user.id } })).toBeNull();
  });
});
