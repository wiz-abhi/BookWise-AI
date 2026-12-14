# Local embeddings and large books

BookWise can generate embeddings **inside the existing Node backend**, without a separate model server, a GPU, or a paid embedding endpoint. The local candidate is multilingual E5-small, so one model serves English, Hindi, and mixed-language text. Its sentence embeddings are for **retrieval**, not answer generation. Gemini still generates answers and can still enrich the character list.

## Vercel Hobby + Render Free

Keep `BOOKWISE_EMBEDDING_MODEL=gemini-embedding-001` on the existing backend. [Render Free](https://render.com/docs/compute-plans) provides 512 MB RAM and 0.1 CPU; the tested multilingual runtime alone used more memory than that. The local model is a staging/self-hosted option for a machine with more headroom, not a recommendation to turn it on for the current deployment. The Vercel frontend does not execute or host the worker.

The quota-aware action on this setup is to persist batches, pace Gemini calls to the actual project limit, and resume without starting over. Set `BOOKWISE_GEMINI_BATCH_DELAY_MS` in the backend to increase the gap between groups of up to five requests. A longer delay helps with per-minute limits; it cannot replenish the daily quota. Do not rapidly retry an exhausted daily quota.

Keep originals on persistent object storage and checkpoints in PostgreSQL. Render Free can [spin down after 15 minutes without inbound traffic](https://render.com/docs/free); its filesystem is ephemeral. Do not use that filesystem for durable production uploads or assume long jobs finish while the service is asleep. Resume a failed job from the library after the host or quota is available. Keep the free hosting limits in mind even when embeddings are not local.

## Try it in staging

1. Back up the staging database and run `npm --prefix backend ci --include=dev` and `npm --prefix backend run migrate` from the repository root. Follow [DEPLOYMENT.md](DEPLOYMENT.md) when upgrading an existing installation. The app does not migrate the database on startup.
2. Set `BOOKWISE_EMBEDDING_MODEL=multilingual-e5-small` in the backend environment and restart the staging app. Leave it unset or use `gemini-embedding-001` to keep the previous default. Upload a new book to exercise the selected model; this setting does not switch old indexes.
3. Allow the backend to download and cache the pinned public model assets at first use. First use after a cache miss can take noticeably longer. Use a writable persistent model cache where the host allows it; model weights are not committed to this repository. Neither inference text nor the vectors are submitted to Hugging Face by the local embedding process. `BOOKWISE_EMBEDDING_CACHE_DIR` sets the cache path; use `BOOKWISE_EMBEDDING_OFFLINE=true` only after the pinned assets are available locally. Use a dedicated worker with at least 1 GiB and measure the rest of the app's memory too. On Linux, set `ONNXRUNTIME_NODE_INSTALL_CUDA=skip` when installing dependencies to avoid pulling unused CUDA libraries.
4. Upload a searchable PDF, EPUB or TXT; image-only PDFs still require OCR. Check citation boundaries and relevant passages in both English and Hindi. Restart the worker during a large upload and verify it continues from checkpoints, then ask about a passage near the end. Do not enable local embeddings for all users until the actual hosting plan can sustain the measured CPU, memory, queue latency, and restart behavior.

## Compatibility and scope

- Existing 768-dimensional Gemini vectors remain available. Local 384-dimensional vectors are stored separately and are searched using queries encoded with the same model. No cross-model vector comparison or automatic re-embedding of old books.
- Switching the default back affects only new uploads. To move a book to a different model, re-index the original with that model; existing conversations and progress are not auto-migrated to a new upload.
- Staging uses temporary extra PostgreSQL storage during publication. A failed job keeps its saved passages until resumed or its owning book is deleted. If Redis loses a job, or the service dies between marking it pending and adding it to Bull, an operator must verify there is no live delivery before recovering the orphan; the app does not start duplicate workers on a timer.
- An upload can be checkpointed without being searchable. Until the index is published, do not treat any stored partial batches as a complete book. The first release does not enable chapter-by-chapter chat during indexing.
- No per-request provider quota applies to the local embedding step. This is not unlimited throughput: CPU, memory, storage and time all still matter. Gemini quotas still apply to Gemini-indexed books and Gemini answer generation.

The [upstream E5-small model card](https://huggingface.co/intfloat/multilingual-e5-small) documents its training, tokenizer limits, license, and `query:` / `passage:` prefixes. The [ONNX port](https://huggingface.co/Xenova/multilingual-e5-small) is used for local inference.

## What was tested

- A controlled 48-query English/Hindi retrieval comparison with ONNX Q8 models in Transformers.js 3.8.1: multilingual E5-small hit top 1 in 41/48 and top 3 in 48/48; English BGE-small hit top 1 in 12/48 and top 3 in 25/48. On English passages with English questions the counts were 10/12 and 9/12 respectively. This is a small synthetic set, not a claim about accuracy on every book. It supports one multilingual model without an upload language selector.
- Real 384-dimensional CPU embeddings for English and Hindi were tested offline after downloading the pinned model. The adapter enforces the 512-token input cap, uses the model's query/passage prefixes, and rejects invalid vectors. Process memory in the small real-model runs was already well over the Render Free allowance.
- A searchable synthetic 1,000-page PDF was parsed and indexed in local pgvector with simulated vectors and queue interruption, then resumed and queried for its last page. This exercises storage/retry behavior, not production throughput. `tests/epic-check.mjs` documents the disposable database check.
