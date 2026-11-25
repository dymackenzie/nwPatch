import { describe, expect, it } from "vitest";
import { bandRows } from "../src/frame.ts";
import {
  indexPack,
  labelFor,
  type PackFile,
  parseFigmaLink,
  pickFrame,
  refresh,
} from "../src/frames.ts";

const file = (name: string, created: number, width: number, height: number): PackFile => ({
  name,
  created,
  width,
  height,
});

describe("frame pack labels", () => {
  it("labels whole pages by device and states by name", () => {
    expect(labelFor("HackCamp Handoff.png", 1531, 12234)).toBe("desktop-page");
    expect(labelFor("iPhone 16 - 1.png", 393, 10582)).toBe("phone-page");
    expect(labelFor("Navbar Hover.png", 1531, 120)).toBe("navbar-hover-desktop");
    expect(labelFor("FAQ expanded mobile.png", 393, 900)).toBe("faq-expanded-phone");
  });

  it("keeps the newest file per label and honours overrides", () => {
    const pack = indexPack(
      [
        file("Handoff v2.png", 300, 1531, 12000),
        file("Handoff.png", 100, 1531, 12234),
        file("iPhone 16 - 1.png", 200, 393, 10582),
        file("sheep.png", 400, 1531, 800),
      ],
      { "sheep.png": "sheep-hover-desktop" },
    );
    expect(pack.get("desktop-page")?.name).toBe("Handoff v2.png");
    expect(pack.get("phone-page")?.name).toBe("iPhone 16 - 1.png");
    expect(pack.get("sheep-hover-desktop")?.name).toBe("sheep.png");
  });

  it("picks the state frame for hover reports and the page otherwise", () => {
    const pack = indexPack([
      file("Handoff.png", 1, 1531, 12234),
      file("Navbar Hover.png", 2, 1531, 120),
    ]);
    expect(pickFrame(pack, "navbar", "laptop", "hover")?.label).toBe("navbar-hover-desktop");
    expect(pickFrame(pack, "faq", "laptop")?.label).toBe("desktop-page");
    expect(pickFrame(pack, "faq", "phone")).toBeNull();
    const withSection = indexPack([
      file("Handoff.png", 1, 1531, 12234),
      file("faq.png", 2, 393, 541),
    ]);
    expect(pickFrame(withSection, "faq", "phone")).toMatchObject({
      label: "faq-phone",
      page: false,
    });
  });

  it("crops the section's band at the frame's scale, with a margin", () => {
    expect(bandRows(12234, { top: 6828, bottom: 7984, pageHeight: 12271 })).toEqual({
      y: 6727,
      height: 1313,
    });
    expect(bandRows(1000, { top: 0, bottom: 100, pageHeight: 1000 }).y).toBe(0);
  });
});

describe("figma links", () => {
  it("reads design, file, proto and branch URLs and fixes node ids", () => {
    expect(
      parseFigmaLink("https://www.figma.com/design/AbC123/HackCamp?node-id=12-34&t=x"),
    ).toEqual({ file: "AbC123", node: "12:34" });
    expect(parseFigmaLink("https://figma.com/file/AbC123/HackCamp")).toEqual({
      file: "AbC123",
      node: null,
    });
    expect(parseFigmaLink("https://www.figma.com/proto/AbC123/HackCamp?node-id=1-2")).toEqual({
      file: "AbC123",
      node: "1:2",
    });
    expect(
      parseFigmaLink("https://www.figma.com/design/AbC123/branch/BrX9/HackCamp?node-id=5-6"),
    ).toEqual({ file: "BrX9", node: "5:6" });
    expect(parseFigmaLink("https://evil.com/design/AbC123")).toBeNull();
    expect(parseFigmaLink("not a url")).toBeNull();
  });
});

describe("frame refresh against a mocked Figma", () => {
  function mock(version = "v2", fail?: number) {
    const calls: string[] = [];
    const fetcher = (async (input: string | URL | Request) => {
      const url = String(input);
      calls.push(url.replace("https://api.figma.com/v1", ""));
      if (fail && url.includes("/images/")) return new Response("", { status: fail });
      if (url.includes("/meta")) return Response.json({ file: { version } });
      if (url.includes("/nodes")) {
        return Response.json({
          nodes: {
            "1:2": {
              document: {
                children: [
                  { id: "3:4", name: "Handoff", type: "FRAME" },
                  { id: "5:6", name: "iPhone 16 - 1", type: "FRAME" },
                  { id: "7:8", name: "notes", type: "TEXT" },
                ],
              },
            },
          },
        });
      }
      if (url.includes("/images/"))
        return Response.json({
          images: { "3:4": "https://s3.test/a.png", "5:6": "https://s3.test/b.png" },
        });
      return new Response(new Uint8Array([137, 80, 78, 71]));
    }) as typeof fetch;
    return { calls, fetcher };
  }
  const tier1 = (calls: string[]) =>
    calls.filter((c) => c.includes("/nodes") || c.includes("/images/"));

  it("renders the whole pack with one nodes call and one images call", async () => {
    const { calls, fetcher } = mock();
    let saved = {};
    const published: string[] = [];
    const r = await refresh({
      token: "t",
      file: "KEY",
      page: "1-2",
      fetcher,
      store: {
        get: async () => null,
        put: async (s) => {
          saved = s;
        },
      },
      publish: async (files) => void published.push(...files.map((f) => f.name)),
    });
    expect(r).toEqual({ status: "rendered", count: 2 });
    expect(tier1(calls)).toEqual([
      "/files/KEY/nodes?ids=1%3A2&depth=1",
      "/images/KEY?ids=3%3A4%2C5%3A6&format=png&scale=1",
    ]);
    expect(published).toEqual(["Handoff.png", "iPhone 16 - 1.png"]);
    expect(saved).toMatchObject({ rendered_version: "v2" });
  });

  it("makes no Tier 1 call when the file hasn't changed, and none within the hour", async () => {
    const { calls, fetcher } = mock("v2");
    const publish = async () => {
      throw new Error("should not publish");
    };
    const r = await refresh({
      token: "t",
      file: "KEY",
      page: "1:2",
      fetcher,
      publish,
      now: 10 * 3_600_000,
      store: { get: async () => ({ rendered_version: "v2", checked_at: 0 }), put: async () => {} },
    });
    expect(r.status).toBe("unchanged");
    expect(tier1(calls)).toEqual([]);
    const again = await refresh({
      token: "t",
      file: "KEY",
      page: "1:2",
      fetcher,
      publish,
      now: 1000,
      store: { get: async () => ({ rendered_version: "v1", checked_at: 0 }), put: async () => {} },
    });
    expect(again.status).toBe("checked-recently");
  });

  it("keeps the old pack on a 429 and says so", async () => {
    const { fetcher } = mock("v3", 429);
    let saved: unknown = "untouched";
    const r = await refresh({
      token: "t",
      file: "KEY",
      page: "1:2",
      fetcher,
      publish: async () => {},
      store: {
        get: async () => ({ rendered_version: "v2" }),
        put: async (s) => {
          saved = s;
        },
      },
    });
    expect(r).toEqual({ status: "stale", error: "figma rate limit" });
    expect(saved).toBe("untouched");
  });
});
