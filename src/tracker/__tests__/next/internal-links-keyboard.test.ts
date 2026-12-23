import { expect, it } from "vitest";
import { load } from "./harness";

it("classifies only the matching trusted click as keyboard, independent of detail=1", async () => {
  const t = load(["internalLinks"], {
    config: {
      internalLinks: { paths: ["/docs", "/other"], hosts: [], keys: [] },
    },
  });
  const a = t.doc.createElement("a"),
    b = t.doc.createElement("a");
  a.href = "/docs";
  b.href = "/other";
  t.doc.body.append(a, b);
  function trusted(event: Event) {
    Object.defineProperty(event, "isTrusted", { value: true });
    return event;
  }
  const enter = () =>
    new t.win.KeyboardEvent("keydown", { bubbles: true, key: "Enter" });
  const click = () =>
    new t.win.MouseEvent("click", { bubbles: true, detail: 1 });
  try {
    a.dispatchEvent(enter());
    a.dispatchEvent(trusted(click())); // synthetic key cannot mark click
    a.dispatchEvent(trusted(enter()));
    a.dispatchEvent(trusted(click()));
    a.dispatchEvent(trusted(click())); // prior click consumed the key
    a.dispatchEvent(trusted(enter()));
    b.dispatchEvent(trusted(click())); // different anchor
    a.dispatchEvent(trusted(enter()));
    a.dispatchEvent(
      trusted(new t.win.MouseEvent("pointerdown", { bubbles: true })),
    );
    a.dispatchEvent(trusted(click()));
    expect((await t.records()).map((r) => r.properties.method)).toEqual([
      "link",
      "keyboard",
      "link",
      "link",
      "link",
    ]);
  } finally {
    await t.win.happyDOM.close();
  }
});
