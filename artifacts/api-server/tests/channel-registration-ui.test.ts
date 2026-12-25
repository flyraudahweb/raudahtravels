// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const toastSpy = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastSpy, toasts: [], dismiss: vi.fn() }),
  toast: toastSpy,
}));

import ChannelRegistrationCard from "../../raudah-travels/src/components/ChannelRegistrationCard";
import RegistrationAgentSettings from "../../raudah-travels/src/components/admin/RegistrationAgentSettings";

let root: Root;
let client: QueryClient;
const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", fetchMock.mockReset());
  toastSpy.mockReset();
  client = new QueryClient({
    defaultOptions: { queries: { staleTime: 0, retry: false } },
  });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function render(child: ReturnType<typeof h>) {
  await act(async () => {
    root.render(h(QueryClientProvider, { client }, child));
  });
}

async function setInputValue(id: string, value: string) {
  const input = document.getElementById(id) as HTMLInputElement | null;
  expect(input, `input #${id}`).not.toBeNull();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input!, value);
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    input!.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function clickButtonContaining(text: string) {
  const btn = Array.from(document.querySelectorAll("button")).find((b) =>
    b.textContent?.includes(text),
  );
  expect(btn, `button containing "${text}"`).toBeDefined();
  expect(btn!.disabled, `button "${text}" disabled`).toBe(false);
  await act(async () => {
    btn!.click();
  });
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 1. ChannelRegistrationCard
 * ═══════════════════════════════════════════════════════════════════════════ */

describe("ChannelRegistrationCard", () => {
  it("renders hidden for normal users when channel registration is disabled", async () => {
    fetchMock.mockResolvedValue(
      Response.json({
        enabled: false,
        whatsappEnabled: false,
        whatsappProvider: null,
        whatsappNumber: "",
        whatsappUrl: null,
        telegramEnabled: false,
        telegramBotUsername: "",
        telegramUrl: null,
      }),
    );

    await render(h(ChannelRegistrationCard, { mode: "user", packageId: "umrah-1" }));

    await vi.waitFor(async () => {
      await act(async () => {});
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/public/channel-registration",
        expect.objectContaining({ credentials: "include" }),
      );
    });
    await act(async () => {});
    expect(document.querySelector('[data-testid="channel-registration-card-user"]')).toBeNull();
    expect(document.body.textContent?.trim()).toBe("");
  });

  it("renders WhatsApp and Telegram launch links with pkg_ deep links when enabled for users", async () => {
    fetchMock.mockResolvedValue(
      Response.json({
        enabled: true,
        whatsappEnabled: true,
        whatsappProvider: "twilio",
        whatsappNumber: "14155238886",
        whatsappUrl: "https://wa.me/14155238886?text=Hi",
        telegramEnabled: true,
        telegramBotUsername: "flyraudah_reg_bot",
        telegramUrl: "https://t.me/flyraudah_reg_bot",
      }),
    );

    await render(
      h(ChannelRegistrationCard, {
        mode: "user",
        packageId: "pkg123",
        packageName: "Ramadan Executive Umrah",
      }),
    );

    await vi.waitFor(async () => {
      await act(async () => {});
      expect(document.querySelector('[data-testid="channel-registration-card-user"]')).not.toBeNull();
    });

    expect(document.body.textContent).toContain("Ramadan Executive Umrah");
    const links = Array.from(document.querySelectorAll("a"));
    const waLink = links.find((a) => a.textContent?.includes("WhatsApp"));
    const tgLink = links.find((a) => a.textContent?.includes("Telegram"));

    expect(waLink?.getAttribute("href")).toBe(
      "https://wa.me/14155238886?text=register%20pkg_pkg123",
    );
    expect(tgLink?.getAttribute("href")).toBe(
      "https://t.me/flyraudah_reg_bot?start=pkg_pkg123",
    );
  });

  it("does not render 'Link my account' for a logged-out user when allowAccountLink falls back to public metadata", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === "/api/channel-links") {
        return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
      }
      if (url === "/api/public/channel-registration") {
        return Response.json({
          enabled: true,
          whatsappEnabled: true,
          whatsappProvider: "twilio",
          whatsappNumber: "14155238886",
          whatsappUrl: "https://wa.me/14155238886?text=Hi",
          telegramEnabled: false,
          telegramBotUsername: "",
          telegramUrl: null,
        });
      }
      return Response.json({});
    });

    await render(h(ChannelRegistrationCard, { mode: "user", allowAccountLink: true }));

    await vi.waitFor(async () => {
      await act(async () => {});
      expect(document.querySelector('[data-testid="channel-registration-card-user"]')).not.toBeNull();
    });

    expect(document.body.textContent).toContain("WhatsApp");
    expect(document.body.textContent).not.toContain("Link my account");
    expect(document.body.textContent).not.toContain("Link your chat to keep bookings synced");
  });

  it.each(["staff", "agent"] as const)(
    "supports Connect flow, LINK code display, 1-tap WhatsApp/Telegram links, and Unlink for %s",
    async (role) => {
      let linked = [
        {
          id: "link-1",
          channel: "whatsapp" as const,
          channelUserId: "2348031234567",
          displayLabel: role === "staff" ? "Desk Phone" : "Agency Phone",
          linkedVia: "portal_code",
          createdAt: new Date().toISOString(),
        },
      ];

      fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url === "/api/channel-links" && (!init?.method || init.method === "GET")) {
          return Response.json({
            role,
            profileName: role === "staff" ? "Amina Staff" : "Bello Agent",
            canDirectBook: role === "staff",
            agentName: role === "agent" ? "Kano Al-Huda Travels" : null,
            agentCode: role === "agent" ? "AGT-777" : null,
            channels: {
              enabled: true,
              whatsappEnabled: true,
              whatsappProvider: "twilio",
              whatsappNumber: "14155238886",
              whatsappUrl: "https://wa.me/14155238886?text=Hi",
              telegramEnabled: true,
              telegramBotUsername: "flyraudah_reg_bot",
              telegramUrl: "https://t.me/flyraudah_reg_bot",
            },
            links: linked,
          });
        }
        if (url === "/api/channel-links/code" && init?.method === "POST") {
          return Response.json({
            code: "LINK-9X7K2M",
            expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
            whatsappUrl: "https://wa.me/14155238886?text=LINK-9X7K2M",
            telegramUrl: "https://t.me/flyraudah_reg_bot?start=LINK-9X7K2M",
          });
        }
        if (url === "/api/channel-links/link-1" && init?.method === "DELETE") {
          linked = [];
          return Response.json({ unlinked: true });
        }
        return Response.json({});
      });

      await render(h(ChannelRegistrationCard, { mode: role }));

      await vi.waitFor(async () => {
        await act(async () => {});
        expect(
          document.querySelector(`[data-testid="channel-registration-card-${role}"]`),
        ).not.toBeNull();
      });

      expect(document.body.textContent).toContain("Twilio WhatsApp");
      expect(document.body.textContent).toContain("Telegram");
      expect(document.body.textContent).toContain("1 linked");
      if (role === "staff") {
        expect(document.body.textContent).toContain("Instant booking & Paystack link enabled");
      } else {
        expect(document.body.textContent).toContain("Agency: Kano Al-Huda Travels");
        expect(document.body.textContent).toContain("/agent AGT-777");
      }

      // Click Connect -> generates LINK-XXXXXX and 1-tap links
      await clickButtonContaining("Connect WhatsApp / Telegram");
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(document.body.textContent).toContain("LINK-9X7K2M");
      });

      const anchors = Array.from(document.querySelectorAll("a"));
      expect(
        anchors.find((a) => a.textContent?.includes("Open in WhatsApp"))?.getAttribute("href"),
      ).toBe("https://wa.me/14155238886?text=LINK-9X7K2M");
      expect(
        anchors.find((a) => a.textContent?.includes("Open in Telegram"))?.getAttribute("href"),
      ).toBe("https://t.me/flyraudah_reg_bot?start=LINK-9X7K2M");

      // Click Unlink -> DELETE /api/channel-links/link-1 removes linked account
      await clickButtonContaining("Unlink");
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(document.body.textContent).toContain("No WhatsApp or Telegram accounts linked yet");
      });
      expect(
        fetchMock.mock.calls.some(
          ([u, opts]) => u === "/api/channel-links/link-1" && opts?.method === "DELETE",
        ),
      ).toBe(true);
    },
  );
});

/* ═══════════════════════════════════════════════════════════════════════════
 * 2. RegistrationAgentSettings
 * ═══════════════════════════════════════════════════════════════════════════ */

describe("RegistrationAgentSettings", () => {
  const baseSettings = {
    enabled: false,
    whatsappProvider: "twilio",
    twilioAccountSid: "",
    twilioAuthToken: "",
    twilioAuthTokenSet: false,
    twilioWhatsAppNumber: "",
    twilioReviewContentSid: "",
    twilioPaymentContentSid: "",
    whatsappPublicNumber: "",
    whatsappAccessToken: "",
    whatsappAccessTokenSet: false,
    whatsappAppSecret: "",
    whatsappAppSecretSet: false,
    whatsappVerifyToken: "",
    whatsappVerifyTokenSet: false,
    whatsappPhoneNumberId: "",
    whatsappApiVersion: "v21.0",
    whatsappReviewTemplate: "",
    whatsappTemplateLanguage: "en",
    telegramBotToken: "",
    telegramBotTokenSet: false,
    telegramWebhookSecret: "",
    telegramWebhookSecretSet: false,
    telegramBotUsername: "",
    geminiKey: "",
    geminiKeySet: false,
    mistralKey: "",
    mistralKeySet: false,
    r2AccountId: "",
    r2AccessKeyId: "",
    r2AccessKeyIdSet: false,
    r2SecretAccessKey: "",
    r2SecretAccessKeySet: false,
    r2BucketName: "raudah-uploads",
    geminiModel: "gemini-2.5-flash",
    mistralModel: "mistral-small-latest",
    autoFallback: true,
    autoApproveCleanRegistrations: false,
    agentInstantPaymentChoice: true,
    sessionTtlHours: 48,
    rateLimitPerMin: 20,
    encryptionReady: true,
    webhookBaseUrl: "https://flyraudah.test",
  };

  it("defaults to Twilio provider view and switches cleanly to Meta Cloud API view", async () => {
    fetchMock.mockResolvedValue(Response.json(baseSettings));

    await render(h(RegistrationAgentSettings));

    await vi.waitFor(async () => {
      await act(async () => {});
      expect(document.body.textContent).toContain("Twilio WhatsApp Configuration");
    });

    const radios = Array.from(document.querySelectorAll('[role="radio"]'));
    const twilioRadio = radios.find((r) => r.textContent?.includes("Twilio WhatsApp"));
    const metaRadio = radios.find((r) => r.textContent?.includes("Meta WhatsApp Cloud API"));

    expect(twilioRadio?.getAttribute("aria-checked")).toBe("true");
    expect(metaRadio?.getAttribute("aria-checked")).toBe("false");
    expect(document.body.textContent).toContain(
      "https://flyraudah.test/api/whatsapp/twilio/webhook",
    );
    expect(document.body.textContent).toContain("Twilio Sandbox & Production Quick Setup");
    expect(document.querySelector("details summary")?.textContent).toContain(
      "Meta WhatsApp Cloud API Configuration",
    );

    // Switch cleanly to Meta Cloud API
    await act(async () => {
      (metaRadio as HTMLButtonElement).click();
    });

    expect(metaRadio?.getAttribute("aria-checked")).toBe("true");
    expect(twilioRadio?.getAttribute("aria-checked")).toBe("false");
    expect(document.body.textContent).toContain("Meta WhatsApp Webhook Callback URL");
    expect(document.body.textContent).toContain("https://flyraudah.test/api/whatsapp/webhook");
    expect(document.querySelector("details summary")?.textContent).toContain(
      "Twilio WhatsApp Configuration (Standby)",
    );
  });

  it("submits Twilio fields, whatsappProvider, and telegramBotUsername on Save", async () => {
    const savedSid = "AC" + "1".repeat(32);
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === "PUT") {
        const sent = JSON.parse(String(init.body));
        return Response.json({
          ...baseSettings,
          ...sent,
          twilioAuthToken: "",
          twilioAuthTokenSet: true,
        });
      }
      return Response.json(baseSettings);
    });

    await render(h(RegistrationAgentSettings));

    await vi.waitFor(async () => {
      await act(async () => {});
      expect(document.getElementById("registration-twilioAccountSid")).not.toBeNull();
    });

    await setInputValue("registration-twilioAccountSid", savedSid);
    await setInputValue("registration-twilioAuthToken", "secret-twilio-token");
    await setInputValue("registration-twilioWhatsAppNumber", "whatsapp:+14155238886");
    await setInputValue("registration-whatsappPublicNumber", "+2348031234567");
    await setInputValue("registration-telegramBotUsername", "flyraudah_reg_bot");

    await clickButtonContaining("Save registration settings");

    await vi.waitFor(async () => {
      await act(async () => {});
      expect(
        fetchMock.mock.calls.some(
          ([u, opts]) => u === "/api/admin/registration-settings" && opts?.method === "PUT",
        ),
      ).toBe(true);
    });

    const putCall = fetchMock.mock.calls.find(
      ([u, opts]) => u === "/api/admin/registration-settings" && opts?.method === "PUT",
    )!;
    const payload = JSON.parse(String(putCall[1].body));
    expect(payload).toMatchObject({
      whatsappProvider: "twilio",
      twilioAccountSid: savedSid,
      twilioAuthToken: "secret-twilio-token",
      twilioWhatsAppNumber: "whatsapp:+14155238886",
      whatsappPublicNumber: "+2348031234567",
      telegramBotUsername: "flyraudah_reg_bot",
    });
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Registration settings saved" }),
    );
  });

  it("displays 400 field errors inline and in toast when Save fails validation", async () => {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === "PUT") {
        return new Response(
          JSON.stringify({
            error: "Invalid registration settings",
            fields: ["twilioAccountSid", "telegramBotUsername"],
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      return Response.json(baseSettings);
    });

    await render(h(RegistrationAgentSettings));

    await vi.waitFor(async () => {
      await act(async () => {});
      expect(document.getElementById("registration-twilioAccountSid")).not.toBeNull();
    });

    await setInputValue("registration-twilioAccountSid", "BAD-SID");
    await setInputValue("registration-telegramBotUsername", "bad username!");

    await clickButtonContaining("Save registration settings");

    await vi.waitFor(async () => {
      await act(async () => {});
      const sidInput = document.getElementById("registration-twilioAccountSid");
      expect(sidInput?.className).toContain("border-red-500");
    });

    const tgInput = document.getElementById("registration-telegramBotUsername");
    expect(tgInput?.className).toContain("border-red-500");
    expect(
      document.body.textContent?.match(/Please check the format of this field\./g)?.length,
    ).toBe(2);
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Could not save",
        variant: "destructive",
        description: expect.stringContaining("Twilio Account SID"),
      }),
    );
    expect(toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        description: expect.stringContaining("Telegram Bot Username"),
      }),
    );
  });

  it("auto-expands the Meta fallback callout when Meta credentials are saved under default Twilio provider", async () => {
    fetchMock.mockResolvedValue(
      Response.json({
        ...baseSettings,
        whatsappProvider: "twilio",
        twilioAccountSid: "",
        twilioAuthTokenSet: false,
        whatsappAccessTokenSet: true,
        whatsappPhoneNumberId: "123456789012345",
      }),
    );

    await render(h(RegistrationAgentSettings));

    await vi.waitFor(async () => {
      await act(async () => {});
      expect(document.body.textContent).toContain(
        "Currently active via Meta Cloud API fallback — switch provider to Meta or add Twilio credentials to migrate",
      );
    });

    const details = document.querySelector("details") as HTMLDetailsElement | null;
    expect(details).not.toBeNull();
    expect(details!.open).toBe(true);
    expect(details!.textContent).toContain("Meta WhatsApp Cloud API Configuration (Fallback Active)");
  });

  it("renders and persists Hybrid Smart Auto-Send and Linked Agent Instant Payment toggles", async () => {
    let savedBody: Record<string, unknown> | null = null;
    fetchMock.mockImplementation(async (_url, opts) => {
      if (opts?.method === "PUT") {
        savedBody = JSON.parse(String(opts.body || "{}"));
        return Response.json({ ...baseSettings, ...savedBody });
      }
      return Response.json(baseSettings);
    });

    await render(h(RegistrationAgentSettings));

    await vi.waitFor(async () => {
      await act(async () => {});
      expect(document.body.textContent).toContain("Hybrid Smart Auto-Send Payment Link (Normal Users)");
      expect(document.body.textContent).toContain("Linked Travel Agent Instant Payment Choice (Paystack or My Wallet)");
    });

    const autoApproveSwitch = document.getElementById("registration-autoApproveCleanRegistrations") as HTMLButtonElement | null;
    const agentChoiceSwitch = document.getElementById("registration-agentInstantPaymentChoice") as HTMLButtonElement | null;
    expect(autoApproveSwitch?.getAttribute("aria-checked")).toBe("false");
    expect(agentChoiceSwitch?.getAttribute("aria-checked")).toBe("true");

    await act(async () => {
      autoApproveSwitch?.click();
      agentChoiceSwitch?.click();
    });
    await clickButtonContaining("Save registration settings");

    await vi.waitFor(async () => {
      await act(async () => {});
      expect(savedBody).not.toBeNull();
    });
    expect(savedBody).toMatchObject({
      autoApproveCleanRegistrations: true,
      agentInstantPaymentChoice: false,
    });
  });
});
