import { describe, it, expect, vi } from "vitest";
import { Window } from "happy-dom";
import { artifactViewerHtml } from "./viewer.js";

/**
 * The viewer's own script, run against a DOM.
 *
 * The other artifact specs read the stream a page is sent; this one reads what
 * the page makes of it — the folding of a card's halves, its state, the pinned
 * checklist, and the markdown that must never become markup. The script is
 * run with its globals handed in rather than evaluated by the DOM library, so
 * the stream is a fake whose frames a spec writes, and the clock is a timer
 * list a spec ticks.
 */

interface Frame {
  data: string;
}

class FakeEventSource {
  static readonly CLOSED = 2;
  static last: FakeEventSource | undefined;
  readonly listeners = new Map<string, ((frame: Frame) => void)[]>();
  onerror: (() => void) | null = null;
  readyState = 0;
  closed = false;

  constructor(readonly url: string) {
    FakeEventSource.last = this;
  }

  addEventListener(name: string, listener: (frame: Frame) => void): void {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
  }

  close(): void {
    this.closed = true;
  }

  emit(name: string, data: unknown): void {
    for (const listener of this.listeners.get(name) ?? [])
      listener({ data: JSON.stringify(data) });
  }
}

const HTML = artifactViewerHtml({ title: "Plan", description: "A plan." });
const SCRIPT = HTML.split("<script>")[1]!.split("</script>")[0]!;
const BODY = HTML.split("<body>")[1]!.split("<script>")[0]!;

/** A link's path: the page reads its kind there, and never its token. */
const linkOf = (kind: string) => `https://agent.test/a/${kind}/h.p.s`;

/** The viewer's script on a fresh DOM at `url`, its requests to `fetch`. */
function load(
  url: string,
  fetch: (url: string) => Promise<Response> = () =>
    Promise.resolve(new Response(null))
) {
  FakeEventSource.last = undefined;
  const window = new Window({ url });
  const document = window.document;
  document.body.innerHTML = BODY;
  const timers: (() => void)[] = [];
  const later: (() => void)[] = [];
  new Function(
    "document",
    "window",
    "location",
    "EventSource",
    "navigator",
    "fetch",
    "setInterval",
    "setTimeout",
    SCRIPT
  )(
    document,
    window,
    window.location,
    FakeEventSource,
    window.navigator,
    fetch,
    (fn: () => void) => timers.push(fn),
    (fn: () => void) => later.push(fn)
  );
  return { window, document, timers, later };
}

/**
 * A page on a fresh DOM, its stream opened and ready on a transcript, live
 * unless `status` says how its run ended, its probes answered by `fetch`.
 */
function page(
  status: string | null = null,
  fetch?: (url: string) => Promise<Response>
) {
  const { document, timers, later } = load(linkOf("transcript"), fetch);
  const stream = FakeEventSource.last!;
  stream.emit("ready", { kind: "transcript", status, now: Date.now() });
  let sequence = 0;
  const entry = (
    text: string,
    detail?: unknown,
    at = Date.now(),
    label = "child 0"
  ) =>
    stream.emit("entry", {
      sequence: ++sequence,
      label,
      text,
      at,
      ...(detail ? { detail } : {})
    });
  return {
    document,
    stream,
    entry,
    later,
    status: () => document.getElementById("status")!.textContent,
    tick: () => timers.forEach((fn) => fn()),
    cards: () => [...document.querySelectorAll(".card")]
  };
}

const APPROVAL = { version: "a1", by: "U04ABC", at: Date.UTC(2026, 0, 3) };

const VERSIONS = {
  title: "Plan",
  format: "markdown",
  live: "b2",
  approved: APPROVAL,
  approvals: [APPROVAL],
  versions: [
    { version: "b2", at: Date.UTC(2026, 0, 2) },
    { version: "a1", at: Date.UTC(2026, 0, 1) }
  ]
};

/** A document's page, served `info` for its versions and `texts` by version. */
function documentPage(
  info: object = VERSIONS,
  texts: Record<string, string> = {
    a1: "first text",
    b2: "# Heading\n\nsecond text"
  },
  query = ""
) {
  const asked: string[] = [];
  const at = linkOf("document");
  const { window, document } = load(at + query, (url) => {
    asked.push(url);
    const path = new URL(url, at);
    if (path.pathname.endsWith("/versions"))
      return Promise.resolve(Response.json(info));
    const text = texts[path.searchParams.get("version") ?? ""];
    return Promise.resolve(
      text === undefined
        ? new Response(null, { status: 404 })
        : new Response(text)
    );
  });
  const status = () => document.getElementById("status")!.textContent;
  return { window, document, asked, status };
}

const labels = (card: {
  querySelectorAll(selector: string): Iterable<{ textContent: string | null }>;
}) =>
  [...card.querySelectorAll(".section-label")].map((node) => node.textContent);

describe("the viewer", () => {
  it("renders prose as markdown built from nodes, and markup as text", () => {
    const { document, entry } = page();
    entry(
      [
        "**bold** and `code` and [docs](https://docs.example/x)",
        "[bad](javascript:alert(1)) <img src=x onerror=alert(1)>",
        "",
        "- one",
        "- two",
        "",
        "```",
        "<b>not bold</b>",
        "```"
      ].join("\n")
    );

    const prose = document.querySelector(".prose")!;
    expect(prose.querySelector("strong")?.textContent).toBe("bold");
    expect(prose.querySelector("p code")?.textContent).toBe("code");
    const links = [...prose.querySelectorAll("a")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      "https://docs.example/x"
    ]);
    // Neither the javascript: link nor the tag became anything but text.
    expect(prose.querySelector("img")).toBeNull();
    expect(prose.textContent).toContain("[bad](javascript:alert(1))");
    expect(prose.textContent).toContain("<img src=x onerror=alert(1)>");
    expect(prose.querySelectorAll("li")).toHaveLength(2);
    expect(prose.querySelector("pre code")?.textContent).toBe(
      "<b>not bold</b>"
    );
    expect(prose.querySelector("b")).toBeNull();
  });

  it("folds a call and its result into one card, in words as well as a glyph", () => {
    const { entry, cards } = page();
    entry("npm test", {
      ref: "t1",
      status: "running",
      title: "Bash",
      sections: [{ label: "Command", body: "npm test", format: "code" }]
    });
    expect(cards()[0]?.querySelector(".sr")?.textContent).toBe("running");

    entry("1 passed", {
      ref: "t1",
      status: "ok",
      sections: [{ label: "Output", body: "1 passed", format: "code" }]
    });

    expect(cards()).toHaveLength(1);
    const card = cards()[0]!;
    expect(card.getAttribute("data-status")).toBe("ok");
    expect(card.querySelector(".sr")?.textContent).toBe("done");
    expect(card.querySelector(".summary-text")?.textContent).toBe("npm test");
    expect(labels(card)).toEqual(["Command", "Output"]);
  });

  it("times a card from its call's entry to its result's", () => {
    const { entry, cards } = page();
    const at = Date.now() - 10_000;
    entry("npm test", { ref: "t1", status: "running", title: "Bash" }, at);
    entry("1 passed", { ref: "t1", status: "ok" }, at + 3_000);
    expect(cards()[0]?.querySelector(".elapsed")?.textContent).toBe("3s");
  });

  /**
   * A live page ticks a running card's age. One that ended inside a second
   * shows no time, rather than the tick it was showing — on a reload, the age
   * of a call made minutes ago.
   */
  it("shows no time for a card that ended within a second", () => {
    const { entry, cards } = page();
    const at = Date.now() - 120_000;
    entry("ls", { ref: "t1", status: "running", title: "Bash" }, at);
    expect(cards()[0]?.querySelector(".elapsed")?.textContent).toBe("2m 0s");
    entry("a b", { ref: "t1", status: "ok" }, at + 200);
    expect(cards()[0]?.querySelector(".elapsed")?.textContent).toBe("");
  });

  /**
   * A call's note that failed live lands on the finish replay — after its
   * result. Folded in arrival order, it would put the card back to running
   * for good.
   */
  it("keeps a card ended when its call lands after its result", () => {
    const { entry, cards } = page();
    entry("1 passed", {
      ref: "t1",
      status: "ok",
      sections: [{ label: "Output", body: "1 passed" }]
    });
    entry("npm test", {
      ref: "t1",
      status: "running",
      title: "Bash",
      sections: [{ label: "Command", body: "npm test" }]
    });

    const card = cards()[0]!;
    expect(cards()).toHaveLength(1);
    expect(card.getAttribute("data-status")).toBe("ok");
    expect(card.querySelector(".title")?.textContent).toBe("Bash");
    expect(card.querySelector(".summary-text")?.textContent).toBe("npm test");
    expect(labels(card)).toEqual(["Command", "Output"]);
  });

  it("stops every card still running when the artifact settles, ref or none", () => {
    const { stream, entry, cards } = page();
    entry("one", { status: "running", title: "A" });
    entry("two", { status: "running", title: "B" });
    entry("three", { ref: "t3", status: "running", title: "C" });

    stream.emit("settled", { status: "completed" });

    expect(cards().map((card) => card.getAttribute("data-status"))).toEqual([
      "stopped",
      "stopped",
      "stopped"
    ]);
    expect(stream.closed).toBe(true);
  });

  it("pins the latest checklist, and clears it on an empty one", () => {
    const { document, entry } = page();
    const todos = document.getElementById("todos")!;
    expect(todos.hasAttribute("hidden")).toBe(true);

    entry("1/2 done", {
      ref: "w1",
      status: "running",
      checklist: [
        { text: "read", state: "done" },
        { text: "write", state: "active" }
      ]
    });
    expect(todos.hasAttribute("hidden")).toBe(false);
    expect(document.getElementById("todos-count")?.textContent).toBe("1/2");

    entry("0/0 done", { ref: "w2", status: "running", checklist: [] });
    expect(todos.hasAttribute("hidden")).toBe(true);
  });

  it("keeps each writer's notes together, whatever order they arrive in", () => {
    const { document, entry } = page();
    entry("a one", undefined, Date.now(), "explorer 0");
    entry("b one", undefined, Date.now(), "explorer 1");
    entry("a two", undefined, Date.now(), "explorer 0");

    const runs = [...document.querySelectorAll(".run")].map((run) => [
      run.querySelector(".run-label")?.textContent,
      ...[...run.querySelectorAll(".prose p")].map((p) => p.textContent)
    ]);
    expect(runs).toEqual([
      ["explorer 0", "a one", "a two"],
      ["explorer 1", "b one"]
    ]);
  });

  /** A reconnect from before a run's end sends its last page again. */
  it("shows an entry once when the stream sends it again", () => {
    const { document, stream } = page();
    const note = {
      sequence: 7,
      label: "child 0",
      text: "once",
      at: Date.now()
    };
    stream.emit("entry", note);
    stream.emit("entry", note);
    expect(document.querySelectorAll(".prose")).toHaveLength(1);
  });

  /** The route closes a stream it said it would, and the browser reopens it. */
  it("takes a close the server announced as no lost connection", () => {
    const { document, stream } = page();
    const status = () => document.getElementById("status")!.textContent;
    stream.emit("resume", {});
    stream.onerror!();
    expect(status()).toBe("live");

    stream.emit("ready", { kind: "transcript", status: null, now: Date.now() });
    stream.onerror!();
    expect(status()).toBe("reconnecting");
  });

  /**
   * A reconnect answered with anything but the stream is one the browser never
   * tries again, announced close or not: only a probe tells a transcript gone
   * from a fault.
   */
  it("says the link opens nothing when the browser gives up on a reconnect", async () => {
    const { stream, status } = page(null, () =>
      Promise.resolve(new Response(null, { status: 404 }))
    );
    stream.emit("resume", {});
    stream.readyState = FakeEventSource.CLOSED;
    stream.onerror!();
    await vi.waitFor(() => expect(status()).toBe("not found"));
  });

  it("opens a new stream after a failed reconnect, showing nothing twice", async () => {
    const { document, stream, entry, later } = page(null, () =>
      Promise.resolve(new Response(null, { status: 503 }))
    );
    entry("one");
    stream.readyState = FakeEventSource.CLOSED;
    stream.onerror!();
    await vi.waitFor(() => expect(later).toHaveLength(1));

    later[0]!();
    const reopened = FakeEventSource.last!;
    expect(reopened).not.toBe(stream);
    reopened.emit("ready", {
      kind: "transcript",
      status: null,
      now: Date.now()
    });
    reopened.emit("entry", {
      sequence: 1,
      label: "child 0",
      text: "one",
      at: Date.now()
    });
    expect(document.querySelectorAll(".prose")).toHaveLength(1);
    expect(document.getElementById("status")!.textContent).toBe("live");
  });

  it("opens a run that already ended as ended, before it settles", () => {
    const { status, entry } = page("completed");
    entry("late");
    expect(status()).toBe("completed");
  });

  it("says how long the stream has been quiet while live, and nothing once settled", () => {
    const { document, stream, entry, tick } = page();
    const pulse = document.getElementById("pulse")!;
    entry("working");
    tick();
    expect(pulse.hasAttribute("hidden")).toBe(false);
    expect(pulse.textContent).toMatch(/^Working · last update \d+s ago$/);

    stream.emit("settled", { status: "completed" });
    expect(pulse.hasAttribute("hidden")).toBe(true);
  });
});

describe("the viewer on a document", () => {
  it("opens the live version, offers every version, and badges the approved one", async () => {
    const { window, document, asked, status } = documentPage();
    const picker = document.getElementById("versions") as unknown as {
      value: string;
      hidden: boolean;
      options: { value: string; textContent: string }[];
      dispatchEvent(event: unknown): void;
    };
    await vi.waitFor(() => expect(status()).toBe("latest"));

    expect(FakeEventSource.last).toBeUndefined();
    expect(document.getElementById("kind")?.textContent).toBe("Plan");
    expect(picker.hidden).toBe(false);
    expect(
      [...picker.options].map((option) =>
        option.textContent.replace(/ · .* · /, " · ")
      )
    ).toEqual(["v2 · latest", "v1 · approved"]);
    expect(picker.value).toBe("b2");
    const doc = document.getElementById("doc")!;
    await vi.waitFor(() => expect(doc.textContent).toContain("second text"));
    // A document's own heading sits below the page's.
    expect(doc.querySelector("h2")?.textContent).toBe("Heading");

    picker.value = "a1";
    picker.dispatchEvent(new window.Event("change"));
    await vi.waitFor(() => expect(doc.textContent).toBe("first text"));
    expect(status()).toBe("approved");
    expect(window.location.search).toBe("?version=a1");
    expect(asked.filter((url) => url.includes("/raw?"))).toEqual([
      expect.stringMatching(/\/raw\?version=b2$/),
      expect.stringMatching(/\/raw\?version=a1$/)
    ]);
  });

  it("says who approved the approved version and when, and only on it", async () => {
    const { window, document, status } = documentPage();
    const approval = document.getElementById("approval")!;
    const format = document.getElementById("format")!;
    await vi.waitFor(() => expect(status()).toBe("latest"));
    expect(format.textContent).toBe("Markdown");
    expect(format.hasAttribute("hidden")).toBe(false);
    expect(approval.hasAttribute("hidden")).toBe(true);

    const picker = document.getElementById("versions") as unknown as {
      value: string;
      dispatchEvent(event: unknown): void;
    };
    picker.value = "a1";
    picker.dispatchEvent(new window.Event("change"));
    await vi.waitFor(() => expect(status()).toBe("approved"));
    expect(approval.hasAttribute("hidden")).toBe(false);
    expect(approval.textContent).toMatch(/^approved .*2026.* by U04ABC$/);
  });

  it("names no approver it was not told of", async () => {
    const { document, status } = documentPage(
      { ...VERSIONS, approved: { ...APPROVAL, by: null } },
      undefined,
      "?version=a1"
    );
    await vi.waitFor(() => expect(status()).toBe("approved"));
    const approval = document.getElementById("approval")!.textContent;
    expect(approval).toMatch(/^approved .*2026/);
    expect(approval).not.toContain(" by ");
  });

  it("opens the version its link names", async () => {
    const { document, status } = documentPage(
      undefined,
      undefined,
      "?version=a1"
    );
    await vi.waitFor(() => expect(status()).toBe("approved"));
    await vi.waitFor(() =>
      expect(document.getElementById("doc")?.textContent).toBe("first text")
    );
  });

  it("runs an HTML document in a frame sandboxed to scripts alone", async () => {
    const { document, asked, status } = documentPage({
      ...VERSIONS,
      format: "html",
      live: "a1",
      approved: null,
      approvals: [],
      versions: [VERSIONS.versions[1]]
    });
    await vi.waitFor(() => expect(status()).toBe("latest"));

    const frame = document.querySelector("#doc iframe")!;
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("src")).toMatch(/\/raw\?version=a1$/);
    expect(document.getElementById("versions")!.hasAttribute("hidden")).toBe(
      true
    );
    // The frame loads it: the page itself never reads the markup.
    expect(asked.filter((url) => url.includes("/raw?"))).toEqual([]);
  });

  /** A response can land after the reader has moved on to another version. */
  it("keeps the version the reader chose when an earlier one's text lands late", async () => {
    let release: () => void = () => {};
    const late = new Promise<void>((resolve) => (release = resolve));
    const at = linkOf("document");
    const { window, document } = load(at, async (url) => {
      const path = new URL(url, at);
      if (path.pathname.endsWith("/versions")) return Response.json(VERSIONS);
      const version = path.searchParams.get("version");
      if (version === "b2") await late;
      return new Response(version === "b2" ? "second text" : "first text");
    });
    const picker = document.getElementById("versions") as unknown as {
      value: string;
      dispatchEvent(event: unknown): void;
    };
    const doc = document.getElementById("doc")!;
    await vi.waitFor(() => expect(picker.value).toBe("b2"));

    picker.value = "a1";
    picker.dispatchEvent(new window.Event("change"));
    await vi.waitFor(() => expect(doc.textContent).toBe("first text"));
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(doc.textContent).toBe("first text");
    expect(document.getElementById("status")?.textContent).toBe("approved");
  });

  /** As the raw and markdown routes do: the live one would be another document. */
  it("opens nothing for a version the artifact does not have", async () => {
    const { document, asked, status } = documentPage(
      undefined,
      undefined,
      "?version=zz"
    );
    await vi.waitFor(() => expect(status()).toBe("not found"));
    expect(document.getElementById("doc")?.textContent).toBe("");
    expect(asked.filter((url) => url.includes("/raw?"))).toEqual([]);
    expect(document.getElementById("versions")!.hasAttribute("hidden")).toBe(
      false
    );
  });

  it("says the link opens nothing once the artifact is gone", async () => {
    const { document } = load(linkOf("document"), () =>
      Promise.resolve(new Response(null, { status: 404 }))
    );
    await vi.waitFor(() =>
      expect(document.getElementById("status")?.textContent).toBe("not found")
    );
  });
});
