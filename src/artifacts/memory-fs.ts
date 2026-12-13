import type { PromiseFsClient } from "isomorphic-git";

/**
 * The file system isomorphic-git is handed: a Worker has no disk, and a write
 * holds only the objects it makes, so a map of paths is all it needs.
 */

type Node =
  | { type: "dir"; mtimeMs: number; ino: number }
  | {
      type: "file";
      data: Uint8Array;
      mode: number;
      mtimeMs: number;
      ino: number;
    };

function fsError(code: string, path: string): Error {
  return Object.assign(new Error(`${code}: ${path}`), { code });
}

const normal = (p: string): string =>
  ("/" + p).replace(/\/+/g, "/").replace(/\/$/, "") || "/";
const parentOf = (p: string): string =>
  normal(p).split("/").slice(0, -1).join("/") || "/";

export function memoryFs(): PromiseFsClient {
  let inodes = 1;
  const nodes = new Map<string, Node>([
    ["/", { type: "dir", mtimeMs: Date.now(), ino: inodes++ }]
  ]);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const stat = (path: string) => {
    const node = nodes.get(normal(path));
    if (!node) throw fsError("ENOENT", path);
    const file = node.type === "file";
    return {
      type: node.type,
      mode: file ? node.mode : 0o40755,
      size: file ? node.data.byteLength : 0,
      ino: node.ino,
      mtimeMs: node.mtimeMs,
      ctimeMs: node.mtimeMs,
      uid: 1,
      gid: 1,
      dev: 1,
      isFile: () => file,
      isDirectory: () => !file,
      isSymbolicLink: () => false
    };
  };

  const readdir = (path: string): string[] => {
    const p = normal(path);
    const node = nodes.get(p);
    if (!node) throw fsError("ENOENT", path);
    if (node.type !== "dir") throw fsError("ENOTDIR", path);
    const prefix = p === "/" ? "/" : `${p}/`;
    return [...nodes.keys()]
      .filter(
        (k) =>
          k !== p &&
          k.startsWith(prefix) &&
          !k.slice(prefix.length).includes("/")
      )
      .map((k) => k.slice(prefix.length));
  };

  return {
    promises: {
      async readFile(path: string, options?: unknown) {
        const node = nodes.get(normal(path));
        if (!node) throw fsError("ENOENT", path);
        if (node.type === "dir") throw fsError("EISDIR", path);
        const encoding =
          typeof options === "string"
            ? options
            : (options as { encoding?: string } | undefined)?.encoding;
        return encoding ? decoder.decode(node.data) : node.data;
      },
      async writeFile(
        path: string,
        data: Uint8Array | string,
        options?: unknown
      ) {
        const p = normal(path);
        const dir = nodes.get(parentOf(p));
        if (dir?.type !== "dir") throw fsError("ENOENT", path);
        nodes.set(p, {
          type: "file",
          data: typeof data === "string" ? encoder.encode(data) : data,
          mode: (options as { mode?: number } | undefined)?.mode ?? 0o100644,
          mtimeMs: Date.now(),
          ino: inodes++
        });
      },
      async unlink(path: string) {
        if (!nodes.delete(normal(path))) throw fsError("ENOENT", path);
      },
      async readdir(path: string) {
        return readdir(path);
      },
      async mkdir(path: string) {
        const p = normal(path);
        if (nodes.has(p)) throw fsError("EEXIST", path);
        if (nodes.get(parentOf(p))?.type !== "dir") {
          throw fsError("ENOENT", path);
        }
        nodes.set(p, { type: "dir", mtimeMs: Date.now(), ino: inodes++ });
      },
      async rmdir(path: string) {
        const p = normal(path);
        if (readdir(p).length > 0) throw fsError("ENOTEMPTY", path);
        nodes.delete(p);
      },
      async stat(path: string) {
        return stat(path);
      },
      async lstat(path: string) {
        return stat(path);
      },
      async readlink(path: string) {
        throw fsError("ENOENT", path);
      },
      async symlink(_target: string, path: string) {
        throw fsError("EPERM", path);
      },
      async chmod() {}
    }
  };
}
