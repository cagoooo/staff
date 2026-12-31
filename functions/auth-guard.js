/**
 * HTTP 函式共用的身分驗證
 *
 * 成員：以 Google 登入、信箱已驗證、名單（users/{uid}）內有資料且未停用
 * 管理員：成員，而且名單上的 role 是 admin
 *
 * 用法：
 *   const caller = await guard.requireAdmin(req, res);
 *   if (!caller) return; // 已回覆 401 或 403
 */
function createAuthGuard({ auth, db, appId }) {
    function deny(res, status, error) {
        res.status(status).json({ success: false, error });
        return null;
    }

    async function requireMember(req, res) {
        const match = /^Bearer (\S+)$/.exec(req.headers.authorization || "");
        if (!match) return deny(res, 401, "請先登入");

        let token;
        try {
            // 第二個參數：連同「帳號已停用、登入已撤銷」一起檢查
            token = await auth.verifyIdToken(match[1], true);
        } catch (err) {
            console.warn("[Auth Guard] Token rejected:", err.code || "unknown");
            return deny(res, 401, "登入已失效，請重新登入");
        }

        if (!token.email || token.email_verified !== true || token.firebase?.sign_in_provider !== "google.com") {
            return deny(res, 403, "請改用學校 Google 帳號登入");
        }

        let user;
        try {
            user = (await db.doc(`artifacts/${appId}/public/data/users/${token.uid}`).get()).data();
        } catch (err) {
            // 查不到名單就當作不通過，不可放行
            console.error("[Auth Guard] Roster lookup failed:", err.code || "unknown");
            return deny(res, 503, "暫時無法確認身分，請稍後再試");
        }
        if (!user || user.disabled === true) {
            return deny(res, 403, "這個帳號沒有使用權限");
        }
        return { uid: token.uid, isAdmin: user.role === "admin" };
    }

    async function requireAdmin(req, res) {
        const caller = await requireMember(req, res);
        if (!caller) return null;
        return caller.isAdmin ? caller : deny(res, 403, "只有管理員可以使用");
    }

    return { requireMember, requireAdmin };
}

module.exports = { createAuthGuard };
