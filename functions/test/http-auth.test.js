// HTTP 函式身分驗證測試：只連本機模擬器，LINE 一律用假的，不會碰到正式環境
// 執行：npm run test:auth
const { test, before, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");

assert.ok(process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST, "必須在模擬器內執行");
assert.match(process.env.GCLOUD_PROJECT || "", /^demo-/, "只能用 demo- 專案");

// 假的 LINE：記下推播，不連外
const pushed = [];
require("@line/bot-sdk").Client.prototype.pushMessage = async (to, message) => { pushed.push({ to, message }); };
process.env.LINE_CHANNEL_ACCESS_TOKEN = "test";
process.env.LINE_CHANNEL_SECRET = "test";
const fetchPath = require.resolve("node-fetch");
require(fetchPath);
require.cache[fetchPath].exports = async () => ({ ok: true, status: 200, json: async () => ({ status: "ready", success: 0 }), text: async () => "" });

const fns = require(process.env.FUNCTIONS_ENTRY ? path.resolve(process.env.FUNCTIONS_ENTRY) : "../index.js");
const { getFirestore } = require("firebase-admin/firestore");
const { getAuth } = require("firebase-admin/auth");
const express = require("express");

const db = getFirestore();
const USERS = "artifacts/default-app-id/public/data/users";
const EVENTS = "artifacts/default-app-id/public/data/school_events";
const FOLLOWERS = "artifacts/default-app-id/public/data/line_followers";
const AUTH_API = `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts`;
let server, base;

async function post(url, body) {
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(r.ok, true, `${url} ${r.status}`);
    return r.json();
}
async function google(name) {
    const r = await post(`${AUTH_API}:signInWithIdp?key=demo`, {
        postBody: `providerId=google.com&id_token=${encodeURIComponent(JSON.stringify({ sub: name, email: `${name}@example.com`, email_verified: true }))}`,
        requestUri: "http://localhost", returnSecureToken: true, returnIdpCredential: true
    });
    return { uid: r.localId, token: r.idToken, email: `${name}@example.com` };
}
const anonymous = async () => {
    const r = await post(`${AUTH_API}:signUp?key=demo`, { returnSecureToken: true });
    return { uid: r.localId, token: r.idToken };
};
const password = async (name) => {
    const r = await post(`${AUTH_API}:signUp?key=demo`, { email: `${name}@example.com`, password: "test-only-pw", returnSecureToken: true });
    await getAuth().updateUser(r.localId, { emailVerified: true });
    const s = await post(`${AUTH_API}:signInWithPassword?key=demo`, { email: `${name}@example.com`, password: "test-only-pw", returnSecureToken: true });
    return { uid: s.localId, token: s.idToken };
};
async function call(name, { method = "POST", token, header, body, query = "" } = {}) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (header) headers.Authorization = header;
    if (method === "POST") headers["Content-Type"] = "application/json";
    const r = await fetch(`${base}/${name}${query}`, { method, headers, body: method === "POST" ? JSON.stringify(body || {}) : undefined });
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { /* 非 JSON */ }
    return { status: r.status, text, json, headers: r.headers };
}

let admin, staff, other, outsider, disabledAdmin, anonAdmin, pwAdmin;

before(async () => {
    const app = express();
    app.use(express.json());
    for (const [name, fn] of Object.entries(fns)) app.all(`/${name}`, (req, res) => fn(req, res));
    await new Promise(r => { server = http.createServer(app).listen(0, "127.0.0.1", r); });
    base = `http://127.0.0.1:${server.address().port}`;

    admin = await google("admin");
    staff = await google("staff");
    other = await google("other");
    outsider = await google("outsider");       // 有 Google 帳號但不在名單
    disabledAdmin = await google("disabled");
    anonAdmin = await anonymous();              // 名單寫 admin 但只是匿名登入
    pwAdmin = await password("pwadmin");        // 名單寫 admin 但不是 Google 登入
});
beforeEach(async () => {
    pushed.length = 0;
    const doc = (u, data) => db.doc(`${USERS}/${u.uid}`).set({ name: "測試", authType: "google", lineUserId: `L-${u.uid}`, lineNotifyEnabled: true, ...data });
    await Promise.all([
        doc(admin, { role: "admin", email: admin.email }), doc(staff, { email: staff.email }), doc(other, { email: other.email }),
        doc(disabledAdmin, { role: "admin", disabled: true }), doc(anonAdmin, { role: "admin" }), doc(pwAdmin, { role: "admin" })
    ]);
});
after(() => server.close());

const forged = () => {
    const enc = o => Buffer.from(JSON.stringify(o)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const p = process.env.GCLOUD_PROJECT;
    // 內容像管理員，但專案不對
    return `${enc({ alg: "none", typ: "JWT" })}.${enc({ aud: "someone-else", iss: "https://securetoken.google.com/someone-else", sub: admin.uid, user_id: admin.uid, iat: now, exp: now + 3600, auth_time: now, email: admin.email, email_verified: true, firebase: { sign_in_provider: "google.com" }, p })}.`;
};

const ADMIN_FUNCTIONS = {
    deleteAuthUser: () => ({ body: { uid: other.uid } }),
    sendLineNotify: () => ({ body: { lineUserId: "Lx", message: "hi" } }),
    triggerDailySummary: () => ({ query: `?userId=${staff.uid}&testDate=2026-01-05` }),
    triggerWeeklySummary: () => ({ query: `?userId=${staff.uid}` }),
    triggerLineApiReport: () => ({ query: "?date=2026-01-05" }),
    sendLineBindInvite: () => ({ body: {} })
};

for (const [name, args] of Object.entries(ADMIN_FUNCTIONS)) {
    const denied = {
        "沒有權杖": [() => ({}), 401],
        "亂打的權杖": [() => ({ token: "abc" }), 401],
        "只有 Bearer 沒有內容": [() => ({ header: "Bearer " }), 401],
        "別的專案的權杖": [() => ({ token: forged() }), 401],
        "一般同仁": [() => ({ token: staff.token }), 403],
        "不在名單的 Google 帳號": [() => ({ token: outsider.token }), 403],
        "已停用的管理員": [() => ({ token: disabledAdmin.token }), 403],
        "匿名身分": [() => ({ token: anonAdmin.token }), 403],
        "非 Google 登入": [() => ({ token: pwAdmin.token }), 403]
    };
    for (const [label, [who, status]] of Object.entries(denied)) {
        test(`${name}：擋下${label}`, async () => {
            const r = await call(name, { ...args(), ...who() });
            assert.equal(r.status, status, r.text);
            assert.equal(pushed.length, 0, "不可發出 LINE");
            if (name === "deleteAuthUser") await getAuth().getUser(other.uid); // 帳號仍在
        });
    }
}

test("一般同仁冒用管理員信箱當 username 也不能發綁定邀請", async () => {
    await db.doc(`${USERS}/${admin.uid}`).update({ email: "x@example.com" });
    await db.doc(`${USERS}/fake`).set({ username: staff.email, role: "admin" });
    const r = await call("sendLineBindInvite", { token: staff.token });
    await db.doc(`${USERS}/fake`).delete();
    assert.equal(r.status, 403, r.text);
});

test("管理員：發送類功能可用", async () => {
    await db.doc(`${FOLLOWERS}/Lf`).set({ lineUserId: "Lf", isBound: false });
    for (const name of ["sendLineNotify", "triggerDailySummary", "triggerWeeklySummary", "triggerLineApiReport", "sendLineBindInvite"]) {
        pushed.length = 0;
        const r = await call(name, { ...ADMIN_FUNCTIONS[name](), token: admin.token });
        assert.equal(r.status, 200, `${name} ${r.text}`);
        assert.equal(r.json.success, true, name);
        // 綁定邀請會多發一則結果報告給管理者
        assert.equal(pushed.length, name === "sendLineBindInvite" ? 2 : 1, name);
    }
});

test("deleteAuthUser：管理員可刪名單內同仁，重複刪除仍回成功", async () => {
    const victim = await google("victim");
    await db.doc(`${USERS}/${victim.uid}`).set({ email: victim.email, authType: "google" });
    for (let i = 0; i < 2; i++) {
        const r = await call("deleteAuthUser", { token: admin.token, body: { email: victim.email } });
        assert.equal(r.status, 200, r.text);
        assert.equal(r.json.success, true);
    }
    await assert.rejects(getAuth().getUser(victim.uid), { code: "auth/user-not-found" });
});
test("deleteAuthUser：名單文件編號不是 uid 的舊資料，用信箱對得上也能刪", async () => {
    const legacy = await google("legacy");
    await db.doc(`${USERS}/legacy-doc`).set({ email: legacy.email, authType: "google" });
    const r = await call("deleteAuthUser", { token: admin.token, body: { email: legacy.email } });
    assert.equal(r.status, 200, r.text);
});
test("deleteAuthUser：不能刪別的系統的帳號，也不能刪自己", async () => {
    assert.equal((await call("deleteAuthUser", { token: admin.token, body: { email: outsider.email } })).status, 403);
    await getAuth().getUser(outsider.uid);
    assert.equal((await call("deleteAuthUser", { token: admin.token, body: { uid: admin.uid } })).status, 400);
    await getAuth().getUser(admin.uid);
});

test("notifySyncStatus：只能通知自己，管理員可通知別人", async () => {
    const body = { userId: staff.uid, enabled: true };
    assert.equal((await call("notifySyncStatus", { body })).status, 401);
    assert.equal((await call("notifySyncStatus", { body, token: "abc" })).status, 401);
    assert.equal((await call("notifySyncStatus", { body, token: anonAdmin.token })).status, 403);
    assert.equal((await call("notifySyncStatus", { body, token: other.token })).status, 403);
    assert.equal(pushed.length, 0);
    assert.equal((await call("notifySyncStatus", { body, token: staff.token })).status, 200);
    assert.equal((await call("notifySyncStatus", { body, token: admin.token })).status, 200);
    assert.deepEqual(pushed.map(p => p.to), [`L-${staff.uid}`, `L-${staff.uid}`]);
});

test("getICalFeed：要有專屬鑰匙才看得到行程", async () => {
    const date = new Date(Date.now() + 5 * 864e5).toISOString().slice(0, 10);
    await db.doc(`${EVENTS}/e1`).set({ title: "測試行程甲", date, authorId: staff.uid, targets: [] });
    const get = (userId, token) => call("getICalFeed", { method: "GET", query: `?userId=${userId}${token === undefined ? "" : `&token=${token}`}` });

    // 舊連結（只有 userId）與假鑰匙
    for (const r of [await get(staff.uid), await get(staff.uid, ""), await get(staff.uid, "wrong"), await get("no-such-user", "x")]) {
        assert.equal(r.status, 403, r.text);
        assert.doesNotMatch(r.text, /測試行程甲|VCALENDAR/);
    }
    assert.equal((await call("getICalFeed", { method: "GET", query: `?userId=${staff.uid}&token=a&token=b` })).status, 400);

    // 領鑰匙要登入
    assert.equal((await call("getICalFeed", {})).status, 401);
    assert.equal((await call("getICalFeed", { token: anonAdmin.token })).status, 403);
    assert.equal((await call("getICalFeed", { token: outsider.token })).status, 403);

    const mine = (await call("getICalFeed", { token: staff.token })).json;
    assert.equal(mine.userId, staff.uid);
    assert.ok(mine.token.length >= 40);
    assert.equal((await call("getICalFeed", { token: staff.token })).json.token, mine.token, "重複領取要是同一把");

    const ok = await get(staff.uid, mine.token);
    assert.equal(ok.status, 200);
    assert.match(ok.text, /測試行程甲/);
    assert.match(ok.headers.get("cache-control"), /private/);

    // 別人的鑰匙開不了我的門
    const theirs = (await call("getICalFeed", { token: other.token })).json;
    assert.equal((await get(staff.uid, theirs.token)).status, 403);

    // 換鎖後舊鑰匙失效
    const renewed = (await call("getICalFeed", { token: staff.token, body: { reset: true } })).json;
    assert.notEqual(renewed.token, mine.token);
    assert.equal((await get(staff.uid, mine.token)).status, 403);
    assert.equal((await get(staff.uid, renewed.token)).status, 200);

    // 停用後鑰匙失效
    await db.doc(`${USERS}/${staff.uid}`).update({ disabled: true });
    assert.equal((await get(staff.uid, renewed.token)).status, 403);
});

test("名單查詢失敗時不放行", async () => {
    const { createAuthGuard } = require("../auth-guard");
    const broken = createAuthGuard({ auth: getAuth(), appId: "x", db: { doc: () => ({ get: async () => { throw new Error("down"); } }) } });
    let status;
    const res = { status(code) { status = code; return this; }, json() {} };
    assert.equal(await broken.requireAdmin({ headers: { authorization: `Bearer ${admin.token}` } }, res), null);
    assert.equal(status, 503);
});
