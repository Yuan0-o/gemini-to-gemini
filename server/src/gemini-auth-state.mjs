/**
 * Pure, dependency-free Gemini / Google authentication state classification helpers.
 * Shared by slot-login-wizard.mjs, slot-pool.mjs, slot-conversations.mjs, and slot-task-browser.mjs.
 */

const COMPANION_AUTH_COOKIE_NAMES = new Set([
  "SID",
  "SAPISID",
  "HSID",
  "SSID",
  "APISID",
  "__Secure-1PSIDTS",
  "__Secure-3PSID",
  "__Secure-1PSIDCC",
  "__Secure-3PSIDCC",
  "__Secure-3PSIDTS",
]);

const GOOGLE_AUTH_PATH_RE = /\b(ServiceLogin|accountchooser|signin\/v[23]|Logout|challenge)\b/i;
const GEMINI_GATE_PATH_RE = /^\/(?:about|faq|privacy|terms|sorry)(?:\/|$)/i;

export function parseUrlSafe(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed);
  } catch {
    return null;
  }
}

export function isGeminiAppUrl(rawUrl) {
  const parsed = parseUrlSafe(rawUrl);
  if (!parsed) return false;
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  const host = parsed.hostname.toLowerCase();
  return host === "gemini.google.com" || host.endsWith(".gemini.google.com");
}

export function isGoogleAuthUrl(rawUrl) {
  const parsed = parseUrlSafe(rawUrl);
  if (!parsed) return false;
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  const host = parsed.hostname.toLowerCase();
  if (
    host === "accounts.google.com" ||
    host.endsWith(".accounts.google.com") ||
    host === "accounts.youtube.com" ||
    host === "myaccount.google.com" ||
    host === "consent.google.com" ||
    host === "consent.youtube.com"
  ) {
    return true;
  }
  return GOOGLE_AUTH_PATH_RE.test(parsed.pathname || "");
}

function isCookieDomainAllowed(domainRaw) {
  const domain = String(domainRaw || "").trim().toLowerCase().replace(/^\./, "");
  if (!domain) return true;
  return (
    domain === "google.com" ||
    domain.endsWith(".google.com") ||
    domain === "googleusercontent.com" ||
    domain.endsWith(".googleusercontent.com")
  );
}

function isValidCookieValue(rawValue) {
  const val = String(rawValue ?? "").trim();
  if (!val) return false;
  const lower = val.toLowerCase();
  if (lower === "deleted" || lower === "null") return false;
  return val.length > 10;
}

export function hasValidGeminiAuthCookies(cookies, nowMs = Date.now()) {
  if (!Array.isArray(cookies) || cookies.length === 0) {
    return { hasPsid: false, hasCompanionAuthCookie: false, expiredPsid: false };
  }

  let hasPsid = false;
  let hasCompanionAuthCookie = false;
  let sawExpiredPsid = false;

  for (const c of cookies) {
    if (!c || typeof c !== "object") continue;
    const name = String(c.name || "").trim();
    if (!name) continue;
    if (!isCookieDomainAllowed(c.domain)) continue;

    const expSec = Number(c.expires);
    const isExpired = Number.isFinite(expSec) && expSec > 0 && expSec * 1000 <= nowMs;
    const validValue = isValidCookieValue(c.value);

    if (name === "__Secure-1PSID") {
      if (isExpired) {
        sawExpiredPsid = true;
      } else if (validValue) {
        hasPsid = true;
      }
      continue;
    }

    if (COMPANION_AUTH_COOKIE_NAMES.has(name) && !isExpired && validValue) {
      hasCompanionAuthCookie = true;
    }
  }

  return {
    hasPsid,
    hasCompanionAuthCookie,
    expiredPsid: sawExpiredPsid && !hasPsid,
  };
}

export function classifyGeminiLoginState({
  url = "",
  title = "",
  cookies = [],
  domInfo = {},
  nowMs = Date.now(),
} = {}) {
  const info = domInfo && typeof domInfo === "object" ? domInfo : {};
  const effectiveUrl = String(url || info.url || "").trim();
  const effectiveTitle = String(title || info.title || "").trim();
  const cookieState = hasValidGeminiAuthCookies(cookies, nowMs);

  const onGemini = isGeminiAppUrl(effectiveUrl);
  const onGoogleAuth = isGoogleAuthUrl(effectiveUrl);
  const parsed = parseUrlSafe(effectiveUrl);
  const pathname = parsed ? parsed.pathname || "/" : "";
  const isSorry = Boolean(info.isSorry) || /\/sorry\//i.test(effectiveUrl);
  const isMarketingOrGate = onGemini && GEMINI_GATE_PATH_RE.test(pathname);

  const cleanAccount = String(info.googleAccount || "").trim();
  const isInvalidAccountLabel =
    !cleanAccount ||
    /\b(not signed in|signed out)\b|未登录|已退出/i.test(cleanAccount) ||
    /^(google\s*account|google\s*账号|google\s*账户|account)$/i.test(cleanAccount);
  const hasAccountLabel = !isInvalidAccountLabel;
  const hasAccountButton =
    info.hasAccountButton !== undefined ? Boolean(info.hasAccountButton) : hasAccountLabel;
  const hasSignInButton = Boolean(info.hasSignInButton || info.hasSignInBtn);
  const hasSignInLink = Boolean(info.hasSignInLink);
  const hasComposer = Boolean(info.hasComposer);
  const hasAuthGateText = Boolean(info.hasAuthGateText);
  const hasDomError = Boolean(info.error);

  const hasAuthenticatedDomProof =
    (hasAccountButton && hasAccountLabel) ||
    (hasComposer && (hasAccountButton || cookieState.hasCompanionAuthCookie));

  // Rule 3: Strict Authenticated Proof on Gemini
  if (
    onGemini &&
    !onGoogleAuth &&
    !isSorry &&
    !isMarketingOrGate &&
    !hasDomError &&
    !hasSignInButton &&
    !hasSignInLink &&
    !hasAuthGateText &&
    !info.hasCaptchaEl &&
    !info.captchaTextMatch &&
    !info.passkeyOnlyMatch &&
    cookieState.hasPsid &&
    hasAuthenticatedDomProof
  ) {
    return {
      isSignedIn: true,
      state: "signed_in",
      reason: "gemini_authenticated",
      heading: "Google 登录已完成",
      hint: cleanAccount || "已登录 Gemini",
      googleAccount: cleanAccount || "Google Account Active",
      url: effectiveUrl,
      cookies: cookieState,
    };
  }

  // Interactive wizard sub-states (always non-signed_in)
  if (info.hasCaptchaEl || info.captchaTextMatch || info.passkeyOnlyMatch || isSorry) {
    const reason = info.hasCaptchaEl
      ? "Google 要求完成图形/人机验证码"
      : info.passkeyOnlyMatch
        ? "Google 要求使用通行密钥 / 安全密钥验证"
        : info.errorText || "Google 触发安全拦截或人机校验";
    return {
      isSignedIn: false,
      state: "captcha_detected",
      reason,
      heading: info.h1 || "需要手动人机验证",
      hint: info.errorText || info.subText || reason,
      url: effectiveUrl,
      cookies: cookieState,
    };
  }

  if (info.hasEmailInput) {
    return {
      isSignedIn: false,
      state: "email",
      reason: "google_email_input",
      heading: info.h1 || "登录 Google 账号",
      hint: info.subText || "请输入你的 Google 邮箱或手机号",
      errorText: info.errorText || "",
      url: effectiveUrl,
      cookies: cookieState,
    };
  }

  if (info.hasPassInput) {
    return {
      isSignedIn: false,
      state: "password",
      reason: "google_password_input",
      heading: info.h1 || "输入密码",
      hint: info.subText || "请输入该 Google 账号的密码（仅内存提交，不落盘不记录）",
      errorText: info.errorText || "",
      url: effectiveUrl,
      cookies: cookieState,
    };
  }

  if (info.promptNumber) {
    return {
      isSignedIn: false,
      state: "prompt_number",
      reason: "google_prompt_number",
      number: info.promptNumber,
      heading: info.h1 || "请在手机上确认登录",
      hint: info.subText || `请在手机 Google 提示中点击「是」，并选择数字 ${info.promptNumber}`,
      canTryAnotherWay: Boolean(info.canTryAnotherWay),
      url: effectiveUrl,
      cookies: cookieState,
    };
  }

  if (info.hasCodeInput) {
    return {
      isSignedIn: false,
      state: "code",
      reason: "google_2fa_code",
      heading: info.h1 || "两步验证",
      hint: info.subText || "请输入收到的 6 位验证码（身份验证器 / 短信 / 邮箱 / 备用码）",
      errorText: info.errorText || "",
      canTryAnotherWay: Boolean(info.canTryAnotherWay),
      url: effectiveUrl,
      cookies: cookieState,
    };
  }

  if (Array.isArray(info.challengeOptions) && info.challengeOptions.length > 0) {
    return {
      isSignedIn: false,
      state: "choose_method",
      reason: "google_choose_method",
      heading: info.h1 || "选择验证方式",
      hint: info.subText || "请选择一种方式完成 Google 两步验证",
      options: info.challengeOptions,
      url: effectiveUrl,
      cookies: cookieState,
    };
  }

  if (Array.isArray(info.interstitialActions) && info.interstitialActions.length > 0) {
    return {
      isSignedIn: false,
      state: "interstitial",
      reason: "google_interstitial",
      heading: info.h1 || "登录确认",
      hint: info.subText || "Google 展示了一个确认页，请点击下方按钮继续",
      actions: info.interstitialActions,
      url: effectiveUrl,
      cookies: cookieState,
    };
  }

  // Rule 1: Google Auth Host / Chooser / ServiceLogin / Logout
  if (onGoogleAuth) {
    const authCopy = `${effectiveTitle} ${info.h1 || ""} ${info.subText || ""}`;
    if (
      /accountchooser/i.test(pathname) ||
      /已退出|选择账号|choose an account|signed out/i.test(authCopy)
    ) {
      return {
        isSignedIn: false,
        state: "waiting",
        reason: "google_account_chooser",
        heading: info.h1 || "请在浏览器中选择或重新登录 Google 账号",
        hint:
          info.subText ||
          info.errorText ||
          "当前处于 Google 账号选择页（可能已退出），请点击账号完成重新验证。",
        canTryAnotherWay: Boolean(info.canTryAnotherWay),
        url: effectiveUrl,
        cookies: cookieState,
      };
    }
    if (/ServiceLogin|signin/i.test(pathname)) {
      return {
        isSignedIn: false,
        state: "waiting",
        reason: "google_signin_page",
        heading: info.h1 || "请在浏览器中完成 Google 登录",
        hint:
          info.subText ||
          info.errorText ||
          "当前处于 Google 登录页面，请完成账号验证后等待跳转到 Gemini。",
        canTryAnotherWay: Boolean(info.canTryAnotherWay),
        url: effectiveUrl,
        cookies: cookieState,
      };
    }
    if (/Logout/i.test(pathname)) {
      return {
        isSignedIn: false,
        state: "waiting",
        reason: "google_logout_page",
        heading: info.h1 || "Google 账号已退出",
        hint: info.subText || "请重新登录 Google 账号以继续使用 Gemini。",
        canTryAnotherWay: Boolean(info.canTryAnotherWay),
        url: effectiveUrl,
        cookies: cookieState,
      };
    }
    return {
      isSignedIn: false,
      state: "waiting",
      reason: "google_auth_page",
      heading: info.h1 || "正在等待 Google 登录验证...",
      hint: info.subText || info.errorText || "请在远程交互浏览器中完成 Google 验证。",
      canTryAnotherWay: Boolean(info.canTryAnotherWay),
      url: effectiveUrl,
      cookies: cookieState,
    };
  }

  // Rule 2: Explicit Sign-Out Guard on Gemini
  if (onGemini && (hasSignInButton || hasSignInLink)) {
    return {
      isSignedIn: false,
      state: "waiting",
      reason: "gemini_sign_in_prompt",
      heading: info.h1 || "Gemini 尚未登录 Google 账号",
      hint: info.subText || "检测到 Gemini 登录入口，请点击「登录」并完成 Google 账号验证。",
      canTryAnotherWay: Boolean(info.canTryAnotherWay),
      url: effectiveUrl,
      cookies: cookieState,
    };
  }

  if (isMarketingOrGate) {
    return {
      isSignedIn: false,
      state: "waiting",
      reason: "gemini_gate_page",
      heading: info.h1 || "正在引导进入 Gemini...",
      hint: info.subText || "请在浏览器中完成确认并进入 Gemini 主页。",
      canTryAnotherWay: Boolean(info.canTryAnotherWay),
      url: effectiveUrl,
      cookies: cookieState,
    };
  }

  if (hasAuthGateText) {
    return {
      isSignedIn: false,
      state: "waiting",
      reason: "gemini_auth_gate",
      heading: info.h1 || "Gemini 需要登录验证",
      hint: info.subText || "请完成 Google 账号登录后进入 Gemini。",
      canTryAnotherWay: Boolean(info.canTryAnotherWay),
      url: effectiveUrl,
      cookies: cookieState,
    };
  }

  const fallbackReason = !onGemini
    ? "non_gemini_url"
    : cookieState.expiredPsid
      ? "expired_auth_cookies"
      : !cookieState.hasPsid
        ? "missing_auth_cookies"
        : "missing_authenticated_dom";

  return {
    isSignedIn: false,
    state: "waiting",
    reason: fallbackReason,
    heading: info.h1 || "正在等待 Google 页面响应...",
    hint: info.subText || info.errorText || "可直接在远程交互浏览器画面中完成登录。",
    canTryAnotherWay: Boolean(info.canTryAnotherWay),
    url: effectiveUrl,
    cookies: cookieState,
  };
}
