// Copyright 2025 The Tari Project
// SPDX-License-Identifier: BSD-3-Clause

// Refreshes the vendored .proto snapshot.
//
//   npm run proto:refresh              -- restore the protos at the pinned SHA
//   npm run proto:refresh -- v5.5.0    -- move the pin to a new tag/branch
//
// Passing a ref resolves it to an immutable commit SHA and rewrites
// tari-proto.pin.json, so a re-pointed tag can never silently change the build.
// Review the resulting `git diff` -- proto changes routinely break codegen.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Command } from "commander";
import {
  PIN_FILE,
  type ProtoPin,
  downloadProtos,
  readPin,
  resolveRef,
  writePin,
} from "./protoPin.js";

export interface RefreshProtosOptions {
  ref?: string;
  readPinFn?: () => ProtoPin;
  writePinFn?: (pin: ProtoPin) => void;
  resolveRefFn?: (repo: string, ref: string) => Promise<{ sha: string }>;
  downloadProtosFn?: (
    pin: Pick<ProtoPin, "repo" | "protoPath">,
    sha: string,
    destDir: string,
  ) => Promise<string[]>;
  logger?: Pick<typeof console, "log">;
}

export async function refreshProtos(
  options: RefreshProtosOptions = {},
): Promise<string[]> {
  const {
    ref,
    readPinFn = readPin,
    writePinFn = writePin,
    resolveRefFn = resolveRef,
    downloadProtosFn = downloadProtos,
    logger = console,
  } = options;

  const pin = readPinFn();

  let sha = pin.sha;
  let tag = pin.tag;

  if (ref) {
    logger.log(`Resolving ${pin.repo}@${ref}...`);
    ({ sha } = await resolveRefFn(pin.repo, ref));
    tag = ref;
    logger.log(`   ${ref} -> ${sha}`);
  } else {
    logger.log(`Restoring pinned snapshot ${pin.tag} (${pin.sha})`);
  }

  // Stage downloads into a temporary directory first so a network error or empty
  // upstream snapshot never wipes the existing vendored .proto files.
  const stageDir = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "tari-proto-refresh-"),
  );
  try {
    const names = await downloadProtosFn(pin, sha, stageDir);
    if (names.length === 0) {
      throw new Error(
        `No .proto files found in ${pin.repo}@${tag} (${sha}) at ${pin.protoPath}`,
      );
    }

    await fs.promises.mkdir(pin.protoPath, { recursive: true });
    for (const name of names) {
      await fs.promises.copyFile(
        path.join(stageDir, name),
        path.join(pin.protoPath, name),
      );
    }

    const expected = new Set(names);
    const existingEntries = await fs.promises.readdir(pin.protoPath, {
      withFileTypes: true,
    });
    for (const entry of existingEntries) {
      if (!expected.has(entry.name)) {
        await fs.promises.rm(path.join(pin.protoPath, entry.name), {
          recursive: true,
          force: true,
        });
      }
    }

    for (const name of names) {
      logger.log(`   downloaded ${path.join(pin.protoPath, name)}`);
    }

    if (ref) {
      writePinFn({ ...pin, tag, sha });
      logger.log(`Updated ${PIN_FILE} -> ${tag} (${sha})`);
    }

    logger.log(
      `Done: ${names.length} proto files at ${tag} (${sha.slice(0, 7)}).`,
    );
    logger.log("Review `git diff` and run `npm run build` before committing.");
    return names;
  } finally {
    await fs.promises.rm(stageDir, { recursive: true, force: true });
  }
}

async function main() {
  const cli = new Command();
  cli
    .name("proto:refresh")
    .description("refresh the vendored Tari proto snapshot")
    .argument(
      "[ref]",
      "tag or branch to move the pin to (e.g. v5.5.0, mainnet). Omit to restore the current pin.",
    );

  const ref = cli.parse(process.argv).args[0];
  await refreshProtos({ ref });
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
