// Copyright 2025 The Tari Project
// SPDX-License-Identifier: BSD-3-Clause

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import hbs from "hbs";
import { hex, script } from "../script.js";
import { collectAsyncIterable, handleGrpcResult } from "./grpcHelpers.js";
import type { ProtoPin } from "../bin/protoPin.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = fs.existsSync(path.join(__dirname, "../partials"))
  ? path.resolve(__dirname, "..")
  : path.resolve(__dirname, "../..");

function createIsolatedHandlebars() {
  const instance = hbs.create();
  instance.registerHelper("hex", hex);
  instance.registerHelper("script", script);
  instance.registerHelper("add", (a: number, b: number) => a + b);
  instance.registerHelper("timestamp", (ts: number) => String(ts));

  const partialsDir = path.join(REPO_ROOT, "partials");
  for (const entry of fs.readdirSync(partialsDir)) {
    if (entry.endsWith(".hbs")) {
      const name = path.basename(entry, ".hbs");
      const source = fs.readFileSync(path.join(partialsDir, entry), "utf8");
      instance.registerPartial(name, source);
    }
  }
  return instance.handlebars;
}

function renderView(
  viewName: string,
  context: Record<string, unknown>,
): string {
  const instance = createIsolatedHandlebars();
  const source = fs.readFileSync(
    path.join(REPO_ROOT, "views", `${viewName}.hbs`),
    "utf8",
  );
  return instance.compile(source)(context);
}

function renderPartial(
  partialName: string,
  context: Record<string, unknown>,
): string {
  const instance = createIsolatedHandlebars();
  return instance.compile(`{{>${partialName} .}}`)(context);
}

test("handleGrpcResult collects Promise<AsyncIterable<T>> and collectAsyncIterable supports AbortSignal and maxItems", async () => {
  async function* streamNumbers() {
    yield 10;
    yield 20;
    yield 30;
  }

  const wrappedAsyncRpc = async () => streamNumbers();
  const resolved = await handleGrpcResult(wrappedAsyncRpc());
  assert.deepEqual(resolved, [10, 20, 30]);

  let iteratorClosed = false;
  const infiniteStream: AsyncIterable<number> = {
    [Symbol.asyncIterator]() {
      let current = 0;
      return {
        async next() {
          current += 1;
          return { value: current, done: false };
        },
        async return() {
          iteratorClosed = true;
          return { value: undefined, done: true };
        },
      };
    },
  };

  const bounded = await collectAsyncIterable(infiniteStream, { maxItems: 2 });
  assert.deepEqual(bounded, [1, 2]);
  assert.equal(iteratorClosed, true);

  const controller = new AbortController();
  controller.abort(new Error("cancelled by caller"));
  await assert.rejects(
    () => collectAsyncIterable(streamNumbers(), { signal: controller.signal }),
    /cancelled by caller/,
  );
});

test("refreshProtos preserves existing vendored protos and pin when download fails or returns empty, and swaps atomically on success", async () => {
  const refreshMod = (await import("../bin/refreshGrpcFiles.js")) as Record<
    string,
    unknown
  >;
  assert.equal(
    typeof refreshMod.refreshProtos,
    "function",
    "refreshGrpcFiles.ts should export refreshProtos without side effects on import",
  );

  const refreshProtos = refreshMod.refreshProtos as (opts: {
    ref?: string;
    readPinFn: () => ProtoPin;
    writePinFn: (pin: ProtoPin) => void;
    resolveRefFn: (repo: string, ref: string) => Promise<{ sha: string }>;
    downloadProtosFn: (
      pin: Pick<ProtoPin, "repo" | "protoPath">,
      sha: string,
      destDir: string,
    ) => Promise<string[]>;
    logger?: Pick<typeof console, "log">;
  }) => Promise<string[]>;

  const tmpWorkspace = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "tari-explorer-refresh-test-"),
  );
  try {
    const protoDir = path.join(tmpWorkspace, "proto");
    await fs.promises.mkdir(protoDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(protoDir, "base_node.proto"),
      'syntax = "proto3";\n',
    );
    await fs.promises.writeFile(
      path.join(protoDir, "obsolete.proto"),
      'syntax = "proto3";\n',
    );

    const initialSha = "a1".repeat(20);
    const nextSha = "b2".repeat(20);
    let writtenPin: ProtoPin | null = null;
    const pin: ProtoPin = {
      repo: "tari-project/tari",
      protoPath: protoDir,
      tag: "v6.0.0",
      sha: initialSha,
    };
    const silentLogger = { log: () => {} };

    // 1. Network failure mid-download must NOT delete existing local .proto files or rewrite pin
    await assert.rejects(
      () =>
        refreshProtos({
          ref: "v6.1.0",
          readPinFn: () => pin,
          writePinFn: (next) => {
            writtenPin = next;
          },
          resolveRefFn: async () => ({ sha: nextSha }),
          downloadProtosFn: async (_p, _s, destDir) => {
            await fs.promises.writeFile(
              path.join(destDir, "partial.proto"),
              "partial",
            );
            throw new Error("simulated GitHub 503 failure");
          },
          logger: silentLogger,
        }),
      /simulated GitHub 503 failure/,
    );
    assert.equal(fs.existsSync(path.join(protoDir, "base_node.proto")), true);
    assert.equal(fs.existsSync(path.join(protoDir, "partial.proto")), false);
    assert.equal(writtenPin, null);

    // 2. Empty upstream proto list must fail without wiping local snapshot
    await assert.rejects(
      () =>
        refreshProtos({
          ref: "v6.1.0",
          readPinFn: () => pin,
          writePinFn: (next) => {
            writtenPin = next;
          },
          resolveRefFn: async () => ({ sha: nextSha }),
          downloadProtosFn: async () => [],
          logger: silentLogger,
        }),
      /No \.proto files found/i,
    );
    assert.equal(fs.existsSync(path.join(protoDir, "base_node.proto")), true);
    assert.equal(writtenPin, null);

    // 3. Successful staged download replaces snapshot, prunes obsolete files, and updates pin
    const names = await refreshProtos({
      ref: "v6.1.0",
      readPinFn: () => pin,
      writePinFn: (next) => {
        writtenPin = next;
      },
      resolveRefFn: async () => ({ sha: nextSha }),
      downloadProtosFn: async (_p, _s, destDir) => {
        await fs.promises.mkdir(destDir, { recursive: true });
        await fs.promises.writeFile(
          path.join(destDir, "base_node.proto"),
          'syntax = "proto3"; // updated\n',
        );
        await fs.promises.writeFile(
          path.join(destDir, "types.proto"),
          'syntax = "proto3";\n',
        );
        return ["base_node.proto", "types.proto"];
      },
      logger: silentLogger,
    });

    assert.deepEqual(names, ["base_node.proto", "types.proto"]);
    assert.equal(
      await fs.promises.readFile(
        path.join(protoDir, "base_node.proto"),
        "utf8",
      ),
      'syntax = "proto3"; // updated\n',
    );
    assert.equal(fs.existsSync(path.join(protoDir, "types.proto")), true);
    assert.equal(fs.existsSync(path.join(protoDir, "obsolete.proto")), false);
    assert.deepEqual(writtenPin, {
      ...pin,
      tag: "v6.1.0",
      sha: nextSha,
    });
  } finally {
    await fs.promises.rm(tmpWorkspace, { recursive: true, force: true });
  }
});

test("checkProtoDrift rejects empty upstream snapshots and reports missing local proto directories cleanly", async () => {
  const driftMod = (await import("../bin/checkProtoDrift.js")) as Record<
    string,
    unknown
  >;
  assert.equal(
    typeof driftMod.checkProtoDrift,
    "function",
    "checkProtoDrift.ts should export checkProtoDrift without side effects on import",
  );

  const checkProtoDrift = driftMod.checkProtoDrift as (opts: {
    readPinFn: () => ProtoPin;
    downloadProtosFn: (
      pin: Pick<ProtoPin, "repo" | "protoPath">,
      sha: string,
      destDir: string,
    ) => Promise<string[]>;
    logger?: Pick<typeof console, "log" | "error">;
  }) => Promise<{ ok: boolean; count: number; problems: string[] }>;

  const tmpWorkspace = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "tari-explorer-drift-test-"),
  );
  try {
    const missingProtoDir = path.join(tmpWorkspace, "missing-protos");
    const pinSha = "c3".repeat(20);
    const silentLogger = { log: () => {}, error: () => {} };

    const emptyResult = await checkProtoDrift({
      readPinFn: () => ({
        repo: "tari-project/tari",
        protoPath: missingProtoDir,
        tag: "v6.0.0",
        sha: pinSha,
      }),
      downloadProtosFn: async () => [],
      logger: silentLogger,
    });
    assert.equal(emptyResult.ok, false);
    assert.ok(emptyResult.problems.some((p) => /no \.proto files/i.test(p)));

    const missingLocalResult = await checkProtoDrift({
      readPinFn: () => ({
        repo: "tari-project/tari",
        protoPath: missingProtoDir,
        tag: "v6.0.0",
        sha: pinSha,
      }),
      downloadProtosFn: async (_p, _s, destDir) => {
        await fs.promises.writeFile(
          path.join(destDir, "base_node.proto"),
          'syntax = "proto3";\n',
        );
        return ["base_node.proto"];
      },
      logger: silentLogger,
    });
    assert.equal(missingLocalResult.ok, false);
    assert.deepEqual(missingLocalResult.problems, [
      "missing locally: base_node.proto",
    ]);
  } finally {
    await fs.promises.rm(tmpWorkspace, { recursive: true, force: true });
  }
});

test("TransactionInput partial renders encrypted_data hex and unescaped <br/> script separators", () => {
  const encryptedBytes = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0xc3, 0x28]);
  // 0x73 = OP_NOP, 0x71 = OP_DUP -> "NOP<br/>DUP"
  const multiOpScript = Buffer.from([0x73, 0x71]);

  const html = renderPartial("TransactionInput", {
    features: { version: 0, output_type: 0, maturity: "0" },
    commitment: Buffer.from([0x01, 0x02]),
    hash: Buffer.from([0x03, 0x04]),
    script: multiOpScript,
    input_data: Buffer.from([0x05]),
    script_signature: {
      ephemeral_commitment: Buffer.from([0x06]),
      ephemeral_pubkey: Buffer.from([0x07]),
      u_a: Buffer.from([0x08]),
      u_x: Buffer.from([0x09]),
      u_y: Buffer.from([0x0a]),
    },
    sender_offset_public_key: Buffer.from([0x0b]),
    output_hash: Buffer.from([0x0c]),
    covenant: Buffer.from([0x0d]),
    version: 0,
    encrypted_data: encryptedBytes,
  });

  assert.ok(
    html.includes(encryptedBytes.toString("hex")),
    "TransactionInput must render encrypted_data hex",
  );
  assert.ok(
    html.includes("NOP<br/>DUP") && !html.includes("&lt;br/&gt;"),
    "TransactionInput must render disassembled script line breaks without escaping <br/>",
  );
});

test("TransactionOutput, TemplateRegistration, and TransactionKernel partials hex-encode binary Buffer fields", () => {
  // Invalid UTF-8 byte sequence that produces replacement characters (\ufffd) if rendered without {{hex ...}}
  const rawBinary = Buffer.from([0xc3, 0x28, 0xff, 0xfe, 0xa0, 0xb1]);
  const expectedHex = rawBinary.toString("hex");

  const outputHtml = renderPartial("TransactionOutput", {
    features: { version: 0, output_type: 0, maturity: "0" },
    commitment: Buffer.from([0x11]),
    hash: Buffer.from([0x22]),
    script: Buffer.from([0x73]),
    sender_offset_public_key: Buffer.from([0x33]),
    metadata_signature: {
      ephemeral_commitment: Buffer.from([0x44]),
      ephemeral_pubkey: Buffer.from([0x55]),
      u_a: Buffer.from([0x66]),
      u_x: Buffer.from([0x77]),
      u_y: Buffer.from([0x88]),
    },
    covenant: rawBinary,
    version: 0,
    payment_reference: Buffer.from([0x99]),
    encrypted_data: Buffer.from([0xaa]),
  });

  assert.ok(
    outputHtml.includes(`<dd>${expectedHex}</dd>`),
    "TransactionOutput covenant Buffer must be hex-encoded",
  );
  assert.ok(!outputHtml.includes("\ufffd"));

  const templateHtml = renderPartial("TemplateRegistration", {
    author_public_key: Buffer.from([0x12, 0x34]),
    author_signature: {
      public_nonce: Buffer.from([0x56]),
      signature: Buffer.from([0x78]),
    },
    template_name: "fungible_vault",
    template_version: 1,
    build_info: {
      repo_url: "https://example.org/repo.git",
      commit_hash: rawBinary,
    },
    binary_sha: Buffer.from([0x9a, 0xbc]),
    binary_url: "https://example.org/template.wasm",
  });

  assert.ok(
    templateHtml.includes(`<dd>${expectedHex}</dd>`),
    "TemplateRegistration build_info.commit_hash Buffer must be hex-encoded",
  );
  assert.ok(!templateHtml.includes("\ufffd"));

  const kernelHtml = renderPartial("TransactionKernel", {
    features: 1,
    fee: "250",
    lock_height: "0",
    excess: Buffer.from([0x11]),
    excess_sig: {
      public_nonce: Buffer.from([0x22]),
      signature: Buffer.from([0x33]),
    },
    hash: Buffer.from([0x44]),
    version: 0,
    burn_commitment: rawBinary,
  });

  assert.ok(
    kernelHtml.includes(expectedHex),
    "TransactionKernel must render non-empty burn_commitment as hex",
  );
});

test("OutputFeatures, SideChainFeatures, and ValidatorNodeRegistration partials render Tari v6 sidechain variants", () => {
  const coinbaseExtra = Buffer.from([0xca, 0xfe, 0xba, 0xbe]);
  const coinbaseHtml = renderPartial("OutputFeatures", {
    version: 0,
    output_type: 1,
    maturity: "120",
    coinbase_extra: coinbaseExtra,
  });
  assert.match(coinbaseHtml, /Coinbase/);
  assert.ok(
    coinbaseHtml.includes(coinbaseExtra.toString("hex")),
    "OutputFeatures must render Buffer coinbase_extra without Handlebars prototype-access denial",
  );

  assert.match(
    renderPartial("OutputFeatures", {
      version: 0,
      output_type: 3,
      maturity: "0",
    }),
    /Validator Node Registration/,
  );
  assert.match(
    renderPartial("OutputFeatures", {
      version: 0,
      output_type: 5,
      maturity: "0",
    }),
    /Sidechain Checkpoint/,
  );
  assert.match(
    renderPartial("OutputFeatures", {
      version: 0,
      output_type: 6,
      maturity: "0",
    }),
    /Sidechain Proof/,
  );

  const exitPubKey = Buffer.from([0xaa, 0xbb, 0xcc, 0xdd]);
  const sidechainPk = Buffer.from([0xee, 0xff, 0x00, 0x11]);
  const vnExitFeaturesHtml = renderPartial("OutputFeatures", {
    version: 0,
    output_type: 7,
    maturity: "10",
    sidechain_feature: {
      sidechain_id: {
        public_key: sidechainPk,
        knowledge_proof: {
          public_nonce: Buffer.from([0x01]),
          signature: Buffer.from([0x02]),
        },
      },
      validator_node_exit: {
        public_key: exitPubKey,
        signature: {
          public_nonce: Buffer.from([0x03]),
          signature: Buffer.from([0x04]),
        },
        max_epoch: "42",
      },
    },
  });

  assert.match(vnExitFeaturesHtml, /Validator Node Exit/);
  assert.ok(!/Standard/.test(vnExitFeaturesHtml));
  assert.ok(vnExitFeaturesHtml.includes(exitPubKey.toString("hex")));
  assert.ok(vnExitFeaturesHtml.includes(sidechainPk.toString("hex")));
  assert.ok(vnExitFeaturesHtml.includes("42"));

  const claimPk = Buffer.from([0x91, 0x92, 0x93]);
  const vnRegHtml = renderPartial("ValidatorNodeRegistration", {
    public_key: Buffer.from([0x10, 0x20]),
    signature: {
      public_nonce: Buffer.from([0x30]),
      signature: Buffer.from([0x40]),
    },
    claim_public_key: claimPk,
    max_epoch: "88",
  });
  assert.ok(vnRegHtml.includes(claimPk.toString("hex")));
  assert.ok(vnRegHtml.includes("88"));
});

test("mempool, search_by_hash_or_height, and blocks views render OutputFeatures and close HTML tags cleanly", () => {
  const mempoolHtml = renderView("mempool", {
    tx: {
      offset: Buffer.from([0x01]),
      body: {
        inputs: [
          {
            features: { version: 0, output_type: 1, maturity: "120" },
            commitment: Buffer.from([0x02]),
            hash: Buffer.from([0x03]),
            script: Buffer.from([0x73]),
            input_data: Buffer.from([0x04]),
            script_signature: {},
            sender_offset_public_key: Buffer.from([0x05]),
          },
        ],
        outputs: [
          {
            features: { version: 0, output_type: 2, maturity: "0" },
            commitment: Buffer.from([0x06]),
            range_proof: "RevealedValue",
            hash: Buffer.from([0x07]),
            script: Buffer.from([0x73]),
            sender_offset_public_key: Buffer.from([0x08]),
            metadata_signature: {},
          },
        ],
        kernels: [],
      },
    },
  });

  assert.match(mempoolHtml, /Coinbase/);
  assert.match(mempoolHtml, /Burn/);

  const searchHtml = renderView("search_by_hash_or_height", {
    title: "Search",
    items: [
      {
        search_type: "#height",
        block_height: "100",
        block_hash: Buffer.from([0xaa, 0xbb]),
      },
    ],
    heights_not_found: ["999"],
    hashes_not_found: ["ab".repeat(32)],
  });

  const openTables = (searchHtml.match(/<table\b/g) || []).length;
  const closeTables = (searchHtml.match(/<\/table>/g) || []).length;
  assert.equal(openTables, 3);
  assert.equal(closeTables, 3);

  const blocksHtml = renderView("blocks", {
    title: "Block 5",
    prevLink: "/blocks/4",
    prevHeight: "4",
    nextLink: "/blocks/6",
    nextHeight: "6",
    header: { pow: { pow_algo: "0" }, timestamp: 0 },
    pows: { 0: "Monero RandomX" },
    body: {
      outputs_length: 0,
      outputs: [],
      outputsFrom: 0,
      inputs_length: 1,
      inputs: [{ features: { version: 0, output_type: 0, maturity: "0" } }],
      inputsFrom: 0,
      kernels_length: 1,
      kernels: [{ features: 0, fee: "10", lock_height: "0", version: 0 }],
      kernelsFrom: 0,
    },
  });

  assert.ok(!blocksHtml.includes("</h4>"));
  assert.ok(!/&lt\s/.test(blocksHtml));
});
