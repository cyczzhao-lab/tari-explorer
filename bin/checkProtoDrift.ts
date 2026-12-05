// Copyright 2025 The Tari Project
// SPDX-License-Identifier: BSD-3-Clause

// Verifies the vendored .proto files still match the pinned upstream commit.
// Exits non-zero on any difference. Run in CI so a hand-edited or stale
// snapshot cannot reach a build.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { type ProtoPin, downloadProtos, readPin } from "./protoPin.js";

export interface CheckProtoDriftOptions {
  readPinFn?: () => ProtoPin;
  downloadProtosFn?: (
    pin: Pick<ProtoPin, "repo" | "protoPath">,
    sha: string,
    destDir: string,
  ) => Promise<string[]>;
  logger?: Pick<typeof console, "log" | "error">;
}

export interface CheckProtoDriftResult {
  ok: boolean;
  count: number;
  problems: string[];
}

export async function checkProtoDrift(
  options: CheckProtoDriftOptions = {},
): Promise<CheckProtoDriftResult> {
  const {
    readPinFn = readPin,
    downloadProtosFn = downloadProtos,
    logger = console,
  } = options;

  const pin = readPinFn();
  const tmpDir = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "tari-proto-"),
  );

  try {
    logger.log(`Checking ${pin.protoPath} against ${pin.tag} (${pin.sha})`);
    const upstream = await downloadProtosFn(pin, pin.sha, tmpDir);

    let vendored: string[] = [];
    try {
      vendored = (await fs.promises.readdir(pin.protoPath))
        .filter((n) => n.endsWith(".proto"))
        .sort();
    } catch (err) {
      if ((err as { code?: string }).code !== "ENOENT") {
        throw err;
      }
    }

    const problems: string[] = [];

    if (upstream.length === 0) {
      problems.push(`no .proto files found upstream at ${pin.protoPath}`);
    }

    for (const name of upstream) {
      if (!vendored.includes(name)) {
        problems.push(`missing locally: ${name}`);
        continue;
      }
      const [a, b] = await Promise.all([
        fs.promises.readFile(path.join(pin.protoPath, name)),
        fs.promises.readFile(path.join(tmpDir, name)),
      ]);
      if (!a.equals(b)) {
        problems.push(`differs from upstream: ${name}`);
      }
    }

    for (const name of vendored) {
      if (!upstream.includes(name)) {
        problems.push(`not present upstream: ${name}`);
      }
    }

    if (problems.length > 0) {
      logger.error(
        `\nVendored protos do not match ${pin.repo}@${pin.tag} (${pin.sha}):`,
      );
      for (const p of problems) {
        logger.error(`  - ${p}`);
      }
      logger.error(
        "\nRun `npm run proto:refresh` to restore the pinned snapshot,",
      );
      logger.error(
        "or `npm run proto:refresh -- <ref>` to move the pin to a new release.",
      );
      return { ok: false, count: upstream.length, problems };
    }

    logger.log(`OK: ${upstream.length} proto files match the pin.`);
    return { ok: true, count: upstream.length, problems: [] };
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  const result = await checkProtoDrift();
  if (!result.ok) {
    process.exit(1);
  }
}

const isMainModule =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  main().catch((err) => {
    console.error("Error:", (err as Error).message);
    process.exit(1);
  });
}
