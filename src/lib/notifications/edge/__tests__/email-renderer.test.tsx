import { describe, expect, it } from "vitest";

import { buildNotificationContent } from "@/lib/notifications/content";
import { renderNotificationEmail } from "@/lib/notifications/edge/email-renderer";
import { renderNotificationPlainText } from "@/lib/notifications/email-text";
import type { NotificationMessage } from "@/lib/notifications/message";
import {
  NOTIFICATION_PREVIEW_PLACES,
  notificationEmailPreviewMessage,
} from "@/lib/notifications/preview-data";

function fallbackMessage(): NotificationMessage {
  return {
    ...notificationEmailPreviewMessage("test", "zh"),
    id: "preview-fallback",
    type: "system",
    title: "Fallback title",
    summary: "Fallback summary",
    bodyText: "Fallback body",
    data: { locale: "zh" },
  };
}

describe("renderNotificationEmail", () => {
  it("renders report html and text in Chinese", async () => {
    const rendered = await renderNotificationEmail({
      message: notificationEmailPreviewMessage("report", "zh"),
      locale: "zh",
      timeZone: "Asia/Shanghai",
    });

    expect(rendered.subject).toContain("每日访问报告");
    expect(rendered.html).toContain("每日访问报告");
    expect(rendered.html).toContain("浏览量");
    expect(rendered.html).toContain("访客数");
    expect(rendered.html).toContain("会话数");
    expect(rendered.html).toContain("热门页面");
    expect(rendered.html).toContain("主要来源");
    expect(rendered.html).toContain("<!doctype html>");
    expect(rendered.html).toContain('<html lang="zh">');
    expect(rendered.html).toContain('<meta charSet="utf-8"/>');
    expect(rendered.html).toContain('name="viewport"');
    expect(rendered.html).toContain('name="color-scheme" content="light"');
    expect(rendered.html).toContain(
      'name="supported-color-schemes" content="light"',
    );
    expect(rendered.html).toContain(
      'name="x-apple-disable-message-reformatting"',
    );
    expect(rendered.html).toContain('role="presentation"');
    expect(rendered.html).toContain("table-layout:fixed");
    expect(rendered.html).toContain("overflow-wrap:anywhere");
    expect(rendered.html).toContain("max-width:640px");
    expect(rendered.html).not.toContain("max-width:680px");
    expect(rendered.html).not.toContain("light dark");
    expect(rendered.html).not.toContain("stylesheet");
    expect(rendered.text).toContain("核心指标");
    expect(rendered.text).not.toContain("<html");
    expect(rendered.text).not.toContain("[object Object]");
  });

  it.each(["en", "zh", "zh-tw", "ja"] as const)(
    "renders insights in %s",
    async (locale) => {
      const { subject, html, text } = await renderNotificationEmail({
        message: notificationEmailPreviewMessage("insight", locale),
        locale,
        timeZone: "UTC",
      });
      expect(subject).toContain("example.com");
      for (const part of ["5,330", "news.ycombinator.com", "signup"]) {
        expect(html).toContain(part);
        expect(text).toContain(part);
      }
      expect(html).not.toContain("undefined");
    },
  );

  it("puts the summary of a report before its numbers", async () => {
    const message = notificationEmailPreviewMessage("report", "en");
    const overview = ["Visitors went up by 16%.", "<b>google.com</b> led."];
    const { html, text } = await renderNotificationEmail({
      message: { ...message, data: { ...message.data, overview } },
      locale: "en",
    });
    expect(html).toContain("AI summary");
    expect(html).toContain(overview[0]);
    expect(html).toContain("1,510");
    expect(html.indexOf(overview[0]!)).toBeLessThan(html.indexOf("1,510"));
    expect(html).toContain("&lt;b&gt;google.com&lt;/b&gt; led.");
    expect(text).toContain(`AI summary:\n- ${overview[0]}`);
  });

  it("renders long report rows with wrapping-safe table styles", async () => {
    const previewMessage = notificationEmailPreviewMessage("report", "zh");
    const message: NotificationMessage = {
      ...previewMessage,
      data: {
        ...previewMessage.data,
        topPages: [
          {
            path: "/posts/very-long-path-without-natural-breaks-abcdefghijklmnopqrstuvwxyz-0123456789",
            views: 123,
          },
        ],
        topReferrers: [
          {
            referrer:
              "very-long-referrer-domain-without-natural-breaks.example.test",
            visits: 45,
          },
        ],
      },
    };

    const rendered = await renderNotificationEmail({
      message,
      locale: "zh",
      timeZone: "Asia/Shanghai",
    });

    expect(rendered.html).toContain("very-long-path-without-natural-breaks");
    expect(rendered.html).toContain("overflow-wrap:anywhere");
    expect(rendered.html).toContain("word-break:break-word");
    expect(rendered.html).toContain("width:116px");
  });

  it("renders threshold html and text in Chinese", async () => {
    const rendered = await renderNotificationEmail({
      message: notificationEmailPreviewMessage("threshold", "zh"),
      locale: "zh",
      timeZone: "Asia/Shanghai",
    });

    expect(rendered.html).toContain("访问量达到阈值");
    expect(rendered.html).toContain("警告");
    expect(rendered.html).toContain("访客数");
    expect(rendered.html).toContain("&gt;=");
    expect(rendered.text).toContain("指标：访客数");
  });

  it("renders milestone html with the shared email design", async () => {
    const rendered = await renderNotificationEmail({
      message: notificationEmailPreviewMessage("milestone", "zh"),
      locale: "zh",
      timeZone: "Asia/Shanghai",
    });

    expect(rendered.html).toContain("达到");
    expect(rendered.html).toContain("成功");
    expect(rendered.html).toContain("里程碑");
    expect(rendered.html).toContain("当前值");
    expect(rendered.text).toContain("已达到流量里程碑");
    expect(rendered.text).toContain("里程碑：50,000");
  });

  it("renders change html with the shared email design", async () => {
    const rendered = await renderNotificationEmail({
      message: notificationEmailPreviewMessage("change", "zh"),
      locale: "zh",
      timeZone: "Asia/Shanghai",
    });

    expect(rendered.html).toContain("流量变化提醒");
    expect(rendered.html).toContain("警告");
    expect(rendered.html).toContain("上期值");
    expect(rendered.html).toContain("变化");
    expect(rendered.text).toContain("变化了");
    expect(rendered.text).toContain("上期值：920");
    expect(rendered.text).toContain("当前值：1,860");
    expect(rendered.text).toContain("变化：102%");
  });

  it("returns the same text as the direct plain text renderer", async () => {
    const message = notificationEmailPreviewMessage("change", "en");
    const rendered = await renderNotificationEmail({
      message,
      locale: "en",
      timeZone: "UTC",
    });
    const content = buildNotificationContent({ ...message, locale: "en" });

    expect(rendered.text).toBe(
      renderNotificationPlainText({
        content,
        message,
        locale: "en",
        timeZone: "UTC",
      }),
    );
  });

  it("renders health html and text with timezone", async () => {
    const rendered = await renderNotificationEmail({
      message: notificationEmailPreviewMessage("health", "zh"),
      locale: "zh",
      timeZone: "Asia/Shanghai",
    });

    expect(rendered.html).toContain("最后收到数据");
    expect(rendered.html).toContain("严重");
    expect(rendered.text).toContain("最后收到数据：");
    expect(rendered.text).toContain("2026");
  });

  it("renders fallback messages without object or html leakage", async () => {
    const rendered = await renderNotificationEmail({
      message: fallbackMessage(),
      locale: "zh",
    });

    expect(rendered.subject).toBe("Fallback title");
    expect(rendered.text).toContain("Fallback body");
    expect(rendered.html).not.toContain("[object Object]");
    expect(rendered.text).not.toContain("<html");
  });

  it("links to this instance and shows pictures with words around them", async () => {
    const rendered = await renderNotificationEmail({
      message: notificationEmailPreviewMessage("report", "en"),
      locale: "en",
      timeZone: "UTC",
      baseUrl: "https://app.test",
      places: NOTIFICATION_PREVIEW_PLACES,
      imageUrl: (chart, tone) =>
        `https://app.test/${tone}/${chart.values.length}`,
    });
    expect(rendered.html).toContain('src="https://app.test/neutral/24"');
    expect(rendered.html).toContain(
      'href="https://app.test/en/app/example/example-com"',
    );
    expect(rendered.html).toContain(
      'href="https://app.test/en/app/example/notifications"',
    );
    expect(rendered.text).toContain(
      "https://app.test/en/app/example/example-com",
    );
    expect(rendered.text).toContain("(+16%)");
  });

  it("has neither links nor pictures without an address", async () => {
    for (const type of ["report", "insight", "threshold", "change"] as const) {
      const { html, text } = await renderNotificationEmail({
        message: notificationEmailPreviewMessage(type, "en"),
        locale: "en",
      });
      expect(html).not.toContain("<img");
      expect(html).not.toContain("href=");
      expect(text).not.toContain("https://");
    }
  });

  it("limits the pictures of insights and survives without them", async () => {
    const sample = notificationEmailPreviewMessage("insight", "en");
    const [, first] = sample.data.insights as { changeId: number }[];
    const message = {
      ...sample,
      data: {
        ...sample.data,
        insights: Array.from({ length: 9 }, (_, index) => ({
          ...first,
          changeId: index + 1,
          siteId: `site-${index % 2}`,
          site: `${index % 2}.example`,
        })),
      },
    };
    const render = (url: string | null) =>
      renderNotificationEmail({ message, locale: "en", imageUrl: () => url });
    const { html } = await render("https://app.test/image");
    expect(html.split("<img").length - 1).toBe(6);
    expect(html.split("+160%").length - 1).toBe(9);
    expect(html).toContain("1.example");
    expect((await render(null)).html).not.toContain("<img");
  });
});
