/**
 * @vitest-environment jsdom
 *
 * The "Install Digital Foreman" banner belongs to the app (Command Center,
 * client portal, onboarding). Homeowners on the public marketing pages must
 * never see it: on a phone it sits over the contact form and the CTAs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";

let currentLocation = "/";

vi.mock("wouter", () => ({
  useLocation: () => [currentLocation, vi.fn()],
}));

vi.mock("@/hooks/useMobile", () => ({
  useIsMobile: () => true,
}));

async function load() {
  vi.resetModules();
  return await import("./PWAInstallPrompt");
}

function fireInstallPrompt() {
  const event = new Event("beforeinstallprompt") as Event & {
    prompt: () => Promise<void>;
    userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
  };
  event.prompt = () => Promise.resolve();
  event.userChoice = Promise.resolve({ outcome: "dismissed" });
  act(() => {
    window.dispatchEvent(event);
  });
}

beforeEach(() => {
  localStorage.clear();
  window.matchMedia = vi.fn().mockReturnValue({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("isInstallableAppRoute", () => {
  it("accepts the app's own areas", async () => {
    const { isInstallableAppRoute } = await load();
    for (const path of [
      "/admin",
      "/admin/leads",
      "/portal",
      "/portal/projects/7?tab=photos",
      "/onboarding",
    ]) {
      expect(isInstallableAppRoute(path)).toBe(true);
    }
  });

  it("rejects every public marketing page", async () => {
    const { isInstallableAppRoute } = await load();
    const { PUBLIC_ROUTES } = await import("@shared/siteRoutes");
    for (const { path } of PUBLIC_ROUTES) {
      expect(isInstallableAppRoute(path)).toBe(false);
    }
    expect(isInstallableAppRoute("/portfolio/tadlock-residence")).toBe(false);
    expect(isInstallableAppRoute("/auth/login")).toBe(false);
    expect(isInstallableAppRoute("/administrator")).toBe(false);
  });
});

describe("PWAInstallPrompt", () => {
  it("stays hidden on a marketing page even when the browser offers install", async () => {
    currentLocation = "/contact";
    const { PWAInstallPrompt } = await load();
    render(<PWAInstallPrompt />);
    fireInstallPrompt();
    expect(screen.queryByText("Install Digital Foreman")).toBeNull();
  });

  it("shows inside the app, with a labelled dismiss button", async () => {
    currentLocation = "/admin";
    const { PWAInstallPrompt } = await load();
    render(<PWAInstallPrompt />);
    fireInstallPrompt();
    expect(screen.getByText("Install Digital Foreman")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Dismiss install prompt" })
    ).toBeTruthy();
  });
});

describe("IOSInstallHint", () => {
  const iosSafari =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

  beforeEach(() => {
    Object.defineProperty(window.navigator, "userAgent", {
      value: iosSafari,
      configurable: true,
    });
  });

  it("never appears on a marketing page", async () => {
    vi.useFakeTimers();
    currentLocation = "/";
    const { IOSInstallHint } = await load();
    render(<IOSInstallHint />);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(
      screen.queryByRole("button", { name: "Dismiss install hint" })
    ).toBeNull();
  });

  it("appears in the client portal", async () => {
    vi.useFakeTimers();
    currentLocation = "/portal";
    const { IOSInstallHint } = await load();
    render(<IOSInstallHint />);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(
      screen.getByRole("button", { name: "Dismiss install hint" })
    ).toBeTruthy();
  });
});
