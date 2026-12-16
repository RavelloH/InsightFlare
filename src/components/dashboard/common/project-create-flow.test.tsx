import { act, type ReactNode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { groupProjectsByType } from "@/components/dashboard/shell/dashboard-shell/navigation";
import { getMessages } from "@/lib/i18n/messages";
import type { ProjectType } from "@/lib/project-type";

import { ProjectCreateFlow } from "./project-create-flow";
import {
  ProjectTypeSelector,
  WEB_PROJECT_ANALYTICS,
} from "./project-type-selector";

vi.mock("@insightflare/ui/auto-resizer", () => ({
  AutoResizer: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@insightflare/ui/auto-transition", () => ({
  AutoTransition: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

const messages = getMessages("en");
let container: HTMLDivElement;
let root: Root;

function Flow({
  onSubmit,
  preview,
}: {
  onSubmit: () => void;
  preview?: boolean;
}) {
  const [domain, setDomain] = useState("");
  const [name, setName] = useState("");
  const [publicSlug, setPublicSlug] = useState("");
  return (
    <ProjectCreateFlow
      messages={messages}
      copy={messages.adminSites}
      name={name}
      domain={domain}
      publicSlug={publicSlug}
      error=""
      creating={false}
      setName={setName}
      setDomain={setDomain}
      setPublicSlug={setPublicSlug}
      onSubmit={onSubmit}
      preview={preview}
    />
  );
}

function button(label: string) {
  return Array.from(container.querySelectorAll("button")).find(
    (element) => element.textContent?.trim() === label,
  )!;
}

function typeValue(input: HTMLInputElement, value: string) {
  const changeValue = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!;
  changeValue.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function submitForm() {
  container
    .querySelector("form")!
    .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}

describe("P1 project creation", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("preselects Web, disables unavailable types, and includes all Web analytics badges", async () => {
    await act(async () =>
      root.render(<ProjectTypeSelector messages={messages} />),
    );
    const group = container.querySelector('[role="radiogroup"]')!;
    const types = Array.from(
      group.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
    );
    expect(
      types.map((type) => [type.getAttribute("aria-checked"), type.disabled]),
    ).toEqual([
      ["true", false],
      ["false", true],
      ["false", true],
    ]);
    expect(container.textContent?.match(/Not available yet/g)).toHaveLength(2);
    const webCard = types[0]!.closest('[data-slot="field"]')!;
    for (const radio of types) {
      const card = radio.closest('[data-slot="field"]')!;
      const useCases = card.querySelector('[id$="-use-cases"]')!;
      expect(useCases.textContent).toContain("For ");
      expect(useCases.closest('[data-slot="disclosure"]')).toBeNull();
    }
    const trigger = webCard.querySelector<HTMLButtonElement>(
      '[data-slot="disclosure-trigger"]',
    )!;
    expect(trigger.textContent).toBe(messages.projects.features);
    const webRadioClick = vi.fn();
    types[0]!.addEventListener("click", webRadioClick);
    const cardLabel = webCard.querySelector<HTMLLabelElement>("label")!;
    await act(async () =>
      cardLabel.querySelector<HTMLElement>('[id$="-use-cases"]')!.click(),
    );
    expect(webRadioClick).toHaveBeenCalledOnce();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(webCard.querySelectorAll("li")).toHaveLength(0);
    await act(async () => trigger.click());
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(webRadioClick).toHaveBeenCalledOnce();
    expect(types[0]!.getAttribute("aria-checked")).toBe("true");
    const badges = Array.from(webCard.querySelectorAll("li")).map(
      (el) => el.textContent,
    );
    expect(badges).toEqual(
      expect.arrayContaining(
        WEB_PROJECT_ANALYTICS.map((key) => messages.navigation[key]),
      ),
    );
    expect(WEB_PROJECT_ANALYTICS).toHaveLength(15);
    expect(badges).toContain("Browser SDK");
    expect(badges).not.toContain("API key authentication");
  });

  it("preserves details across steps and only submits a valid domain", async () => {
    const onSubmit = vi.fn();
    await act(async () => root.render(<Flow onSubmit={onSubmit} />));
    expect(container.querySelector("form")).toBeNull();
    await act(async () => button("Next").click());
    const domainInput = container.querySelector<HTMLInputElement>(
      'input[name="domain"]',
    )!;
    expect(domainInput.required).toBe(true);
    await act(async () => submitForm());
    expect(onSubmit).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "valid domain",
    );
    await act(async () => typeValue(domainInput, "example.com"));
    await act(async () => button("Back").click());
    expect(container.querySelector("form")).toBeNull();
    await act(async () => button("Next").click());
    expect(
      container.querySelector<HTMLInputElement>('input[name="domain"]')?.value,
    ).toBe("example.com");
    await act(async () => submitForm());
    expect(onSubmit).toHaveBeenCalledOnce();
  });

  it("allows previewing details without submitting", async () => {
    const onSubmit = vi.fn();
    await act(async () => root.render(<Flow onSubmit={onSubmit} preview />));
    await act(async () => button("Next").click());
    expect(button(messages.adminSites.create).disabled).toBe(true);
    await act(async () => submitForm());
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("groups projects in type order and recognizes old Web rows", () => {
    const legacy: { name: string; projectType?: ProjectType } = {
      name: "Legacy website",
    };
    const web = { name: "Website", projectType: "web" as const };
    const server = { name: "Server", projectType: "server" as const };
    expect(groupProjectsByType([server, web, legacy])).toEqual([
      { type: "web", projects: [web, legacy] },
      { type: "server", projects: [server] },
    ]);
    expect(groupProjectsByType([])).toEqual([]);
  });
});
