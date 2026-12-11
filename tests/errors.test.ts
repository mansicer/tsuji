import { afterEach, describe, expect, it, vi } from "vitest";

// config.ts 加载时会读 location,这里用不到
vi.mock("../src/config", () => ({ VAD: 0.2 }));
const { errText, UserError } = await import("../src/errors");
const { ApiError } = await import("../src/api");
const { setUiLang } = await import("../src/i18n");

afterEach(() => setUiLang("zh"));

describe("errText", () => {
  it("maps HTTP statuses without showing the code or server text", () => {
    setUiLang("en");
    expect(errText(new ApiError(401, "unauthorized"))).toBe("Your sign-in has expired. Please sign in again");
    expect(errText(new ApiError(429, "rate limited"))).toBe("The server is busy. Please try again shortly");
    expect(errText(new ApiError(502, "upstream: bad gateway"))).toBe("Server error. Please try again later");
    expect(errText(new ApiError(413, "too large"))).toBe("The content is too large to process");
    expect(errText(new ApiError(409, "template needed"))).toBe("Something went wrong. Please try again");
  });

  it("maps network, timeout, microphone and storage errors", () => {
    expect(errText(new TypeError("Failed to fetch"))).toBe("网络连接失败，请检查网络后重试");
    expect(errText(new DOMException("aborted", "AbortError"))).toBe("请求超时，请重试");
    expect(errText(new DOMException("denied", "NotAllowedError"))).toBe("没有获得麦克风权限");
    expect(errText(new DOMException("none", "NotFoundError"))).toBe("没有找到可用的麦克风");
    expect(errText(new DOMException("busy", "NotReadableError"))).toBe("麦克风正被其他应用占用");
    expect(errText(new DOMException("full", "QuotaExceededError"))).toBe("浏览器存储已满");
  });

  it("maps upstream error text and falls back to a generic sentence", () => {
    expect(errText("Rate limit reached for requests")).toBe("服务器繁忙，请稍后再试");
    expect(errText("input_audio_buffer_commit_empty")).toBe("出了点问题，请重试");
    expect(errText(undefined)).toBe("出了点问题，请重试");
  });

  it("shows a UserError's own (already translated) text", () => {
    expect(errText(new UserError("没有找到录音数据"))).toBe("没有找到录音数据");
  });
});
