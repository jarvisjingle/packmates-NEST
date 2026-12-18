# Local Qwen + Gemini bridge

This small Python client lets your local Ollama model and the Cloudflare Hybrid AI Hub work on one prompt. Qwen and Gemini draft answers in parallel; Gemini then reviews both and returns one synthesized answer. Python's standard library is the only dependency.

## Requirements

- Windows PowerShell and Python 3.10 or newer
- Ollama running on this PC, with `qwen3.5:4b` available
- The Cloudflare Hybrid AI Hub Worker with its D1 database, Gemini queue, Gemini API key, and `BRIDGE_TOKEN` configured

The client keeps the Google API key in Cloudflare. It asks for the Hub's `BRIDGE_TOKEN` in a hidden prompt and does not save it. If you no longer have the token value, Cloudflare secrets are write-only: set a new `BRIDGE_TOKEN` in the Worker settings, then use that new value. Rotating it invalidates clients still using the old token.

## Run

From this folder in PowerShell:

```powershell
python hybrid_bridge.py check
python hybrid_bridge.py ask "Explain how these two models can work together"
```

The client checks the Cloudflare Hub, D1, Gemini key/queue, Ollama, and the local model before submitting work. It stays in the foreground while Qwen runs, renews its task lease, and prints progress. Close the window to stop the local Qwen worker. The Hub's Qwen queue is account-wide, so this client can also claim any other queued Qwen task on that same Hub while it is running.

By default the client omits num_ctx, letting Ollama choose from the model and available VRAM. Ollama currently defaults to 4K below 24 GiB VRAM, 32K from 24–48 GiB, and 256K at 48 GiB or more. Larger contexts use more memory; for a task that needs a larger window, set an explicit override:

```powershell
python hybrid_bridge.py --num-ctx 32768 ask "Your prompt"
```

Use `--hub`, `--ollama-model`, or the environment variables `HYBRID_AI_HUB_URL`, `OLLAMA_HOST`, `QWEN_MODEL`, and `QWEN_NUM_CTX` to override defaults. Set `HYBRID_AI_HUB_TOKEN` in your process environment only if you prefer that to the hidden prompt.

Gemini 4 uses low thinking by default for shorter responses. Raise it for harder requests:

```powershell
python hybrid_bridge.py ask --thinking-level high "Review this design"
```

You can override the model with `--gemini-model` if your AI Studio project has access and quota for that model. Gemini 4 Neon currently has zero free-tier quota for this project. There is no fixed Gemini output-token cap by default. To impose a per-call cap, use `--max-output-tokens 4096`; a low cap can truncate a long answer.

## What it does and does not do

Each ask makes one Gemini draft request through the queue, runs one local Qwen request, then makes a second Gemini request to compare and synthesize the drafts. This uses both models concurrently for the first pass and may use more Gemini quota than a single-model answer. It combines their reasoning; it does not merge model weights or add GPU/CPU capacity to Qwen.

The live Hub uses Google's `/v1beta/` `generateContent` endpoint, defaults Gemini 4 to low thinking while allowing per-task overrides, and caps retryable Gemini failures at five attempts. The live Worker is v1.0.3. The local client uses Ollama's selected context unless `--num-ctx` is supplied; it does not reserve a fixed 100k-token window.

