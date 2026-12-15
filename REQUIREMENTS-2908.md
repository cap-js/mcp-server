# BLI 2908: Prepare search models and enforce offline mode

Status: Implemented and reviewed. Local verification passed; cross-platform CI is pending.

## Sources

- [BLI: cap/cdsnode#2908](https://github.tools.sap/cap/cdsnode/issues/2908)
- [Original report: cap-js/mcp-server#214](https://github.com/cap-js/mcp-server/issues/214)
- [Previous implementation: cap-js/mcp-server#215](https://github.com/cap-js/mcp-server/pull/215)
  was closed without merge. Use it as a reference, not as evidence that this BLI is complete.
- Related cache work: [MCP #209](https://github.com/cap-js/mcp-server/pull/209)
  and [AI #83](https://github.com/cap-js/ai/pull/83).

## Goal

After successful online preparation, users can search CAP documentation without network
access. Offline mode must use local documentation, the query embedding model, and the
optional reranker. Missing or invalid resources must cause a local error with a recovery hint.

## Baseline gaps

1. `index.js` calls only `downloadEmbeddings()` for `--download`. It does not wait for
   query-model preparation. Reranker preloading is not part of the command's success condition.
2. `lib/calculateEmbeddings.js` connects to AI SQLite with `embedding.model` and
   `embedding.root`, but does not pass the offline setting. AI can download a missing model.
3. `lib/rerank.js` loads the tokenizer and model without `local_files_only: true`.
   Suppressing startup preloading does not prevent downloads during a search.

The BLI describes an older direct `installModel()` call. The current code delegates model
loading to `@cap-js/ai`. Apply the requirement at the current integration boundary.

## Functional requirements

### R1: Prepare all resources required for search

- `cds-mcp --download` must prepare the documentation bundle and its query embedding model.
- Select the query model from the selected bundle's `code-chunks.json` metadata. This also
  applies when bundle selection uses a cached fallback with a different model.
- Respect `--model` and `CDS_MCP_MODEL` when requesting a bundle. Preserve CLI precedence.
- With `CDS_MCP_RERANK_ENABLED=true`, also prepare the configured reranker and tokenizer.
  Include the files required by `CDS_MCP_RERANK_DTYPE` and `CDS_MCP_RERANK_EXTERNAL_DATA`.
- With reranking disabled, preparation must not load or download reranker files.
- Report success only after all required resources are available and can be loaded through
  the same paths used by search. A cache marker alone is not sufficient validation.
- Apply model preparation when the bundle is already current or a cached bundle is selected.
- On preparation failure, return a nonzero CLI exit code. Do not report partial preparation
  as success. Release temporary database connections so the command can exit.
- Preserve the existing `--download-embeddings` alias and JSON result fields.

### R2: Enforce local-only operation

- `--offline` and `CDS_MCP_OFFLINE=true` must enforce the same offline behavior.
- The offline flag must take effect before module initialization can start network work.
- During offline startup and search, do not request bundle updates, remote metadata,
  query-model files, tokenizer files, or reranker files. Do not attempt network repairs.
- Pass the offline setting to AI query-model loading. Use the supported AI configuration
  rather than a separate cache implementation.
- Restrict both reranker `from_pretrained()` calls to local files in offline mode.
- Enforce the restriction for missing, incomplete, corrupt, and mismatched local models.
- Preserve bundle-model alignment, including cached fallback and `CDS_MCP_OFFLINE_DIR`.
  The directory override selects documentation files; it does not supply model files.
- Preserve normal online loading and download behavior when offline mode is disabled.

This contract covers runtime resource access by `cds-mcp`. Package installation, including
downloads initiated by `npx` before the server starts, is outside this contract.

### R3: Give actionable local errors

- An offline resource error must identify the resource and, for a model, its model name.
- State that offline mode prevents downloading or repairing the resource.
- Give an online preparation hint using `cds-mcp --download`, with the model and reranking
  settings needed for the failing search. Tell users to disable offline mode for preparation.
- For invalid local overrides, identify the affected path and required correction.
- Preserve the underlying error as the cause. Send diagnostics to stderr and preserve MCP
  protocol output. CLI search failures must return a nonzero exit code.
- Do not silently use a different encoder or disable an enabled reranker after a load failure.

### R4: Resolve conflicting options before network access

- Continue to reject `--download --offline`.
- Also reject download mode when `CDS_MCP_OFFLINE=true`, including the download alias.
- Explain that online preparation requires offline mode to be disabled.
- Validate the conflict before imports or startup work can initiate downloads.

The environment-variable conflict rule makes the strict offline contract explicit; the BLI
does not specify precedence for this combination.

### R5: Document the workflow

- Update CLI help and `README.md` to state that offline mode covers documentation and models.
- Explain that `--download` prepares the selected bundle encoder and the enabled reranker.
- Show online preparation followed by offline search, including custom-model and reranking
  settings. Explain that these settings and the prepared caches must match the later search.
- Document missing-resource errors and the download/offline option conflict.

## Implementation locations

| Location | Required responsibility |
| --- | --- |
| `index.js` | Early option validation, complete preparation, CLI result and help text. |
| `lib/searchMarkdownDocs.js` | Bundle selection, offline startup, and preparation coordination. |
| `lib/calculateEmbeddings.js` | Bundle-aligned query model and AI offline configuration. |
| `lib/rerank.js` | Complete online preparation and local-only tokenizer/model loading. |
| `lib/utils.js` | Reuse configuration parsing; share offline resolution if needed. |
| `README.md` | Preparation workflow and offline contract. |

The installed AI 1.3.0 code supports `embedding.offline`. Confirm that the declared dependency
provides the required public API. Preserve AI cache selection and the existing package-root
lookup. Cache relocation is separate from this BLI.

## Acceptance criteria

Use isolated test caches. Count network and model-download attempts; a failed remote request
does not satisfy the offline requirement. Do not rely only on mocking `globalThis.fetch`,
because dependencies can use other network clients.

| ID | Scenario | Expected result |
| --- | --- | --- |
| AC1 | Clean cache; online `--download`; new process runs offline search. | Preparation completes and search returns results with zero runtime network attempts. |
| AC2 | Documentation is current, but the query model is absent. | `--download` prepares the query model before it succeeds. |
| AC3 | Select a custom model through the CLI or environment. | Preparation and offline search use the model recorded in the selected bundle. |
| AC4 | Cached fallback or external offline bundle names another encoder. | Search uses that encoder; it does not assume the configured default. |
| AC5 | Offline query model is missing, incomplete, corrupt, or mismatched. | Local failure identifies the model and recovery action; no download or network repair occurs. |
| AC6 | Reranking is enabled during online preparation. | The configured tokenizer, model, data type, and external weights are ready for a later offline search. |
| AC7 | Offline reranker or tokenizer files are missing or invalid. | Local failure gives a recovery hint; neither loader accesses the network. |
| AC8 | Reranking is disabled. | Preparation and search do not load or download a reranker. |
| AC9 | Repeat offline scenarios with the CLI flag and environment variable, including the directory override. | Both offline controls enforce the same restriction from startup through search. |
| AC10 | Combine either download spelling with either offline control. | The command fails before network work and explains the conflict. |
| AC11 | Preparation fails for any required resource. | The CLI returns a nonzero exit code and does not report complete preparation. |
| AC12 | Offline documentation is missing or corrupt. | Search fails locally without a remote fallback or repair. |
| AC13 | Run the preparation/offline workflow on Linux, macOS, and Windows. | Resource resolution and local-only behavior are consistent. |
| AC14 | Offline mode is disabled and a required model is absent. | Normal online model preparation remains available. |

## Verification and completion

Extend the relevant existing suites, particularly `tests/cli.test.js`,
`tests/downloadEmbeddings.test.js`, `tests/offline.test.js`,
`tests/modelCacheConnection.test.js`, `tests/activeModel.test.js`, and the reranker suites.
Include a fresh-process preparation-to-search check so in-memory state cannot hide missing files.

For the implementation, use Node.js 22.13.0 or later and run:

```sh
npm test
npm run lint
npm run format:check
```

Complete the BLI when all acceptance criteria pass, the workflow is documented, and the
cross-platform verification results are recorded.

## Implementation and review record

The three problems were implemented in sequence by GPT-6.1 Sol subagents. The main agent
reviewed each step before starting the next one.

| Problem | Implementation commits | Review result |
| --- | --- | --- |
| Complete download preparation | `0b375e5`, `13f3a46`, `b3e9b8b` | Accepted after correction of the preparation error details. |
| Offline documentation and query models | `b4e7eea`, `5ed593a` | Accepted. Includes plain SQLite for full-text search startup. |
| Offline reranker | `642392e`, `7b4472f`, `bd763f4`, `f8d0074` | Accepted. Includes local checks for Transformers tokenizer discovery and external weights. |

Final local verification used macOS and Node.js 24.15.0:

- `npm test`: 1,621 tests passed, with zero failures.
- Focused preparation and offline suites: 152 tests passed, with zero failures.
- `npm run lint` and `npm run format:check`: passed.
- Real AI and Hugging Face offline failure tests recorded zero fetch and socket attempts.
- A fresh process completed offline search with real AI and a cached q8 ONNX reranker.
- The reviewer also checked a missing ONNX file with external weights present. The error
  included the recovery hint, and the process recorded zero network attempts.

Verification still required before BLI closure:

- AC13: Run the CI jobs on Linux, macOS, and Windows. The workflow includes Node.js 22 and
  24 coverage; remote CI has not run for this branch.
- External-weight success and corruption have disk-backed loader-fixture coverage. They
  have not been verified with a real external-weight model.

Compatibility note: Offline searches now fail locally for missing or invalid models instead
of downloading them. Both download aliases reject `CDS_MCP_OFFLINE=true` before initialization.
