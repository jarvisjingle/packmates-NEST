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

By default the client omits `num_ctx`, letting Ollama choose from the model and available VRAM. Ollama currently defaults to 4K below 24 GiB VRAM, 32K from 24–48 GiB, and 256K at 48 GiB or more. Larger contexts use more memory; for a task that needs a larger window, set an explicit override:

```powershell
python hybrid_bridge.py --num-ctx 32768 ask "Your prompt"
```

Use `--hub`, `--ollama-model`, or the environment variables `HYBRID_AI_HUB_URL`, `OLLAMA_HOST`, `QWEN_MODEL`, and `QWEN_NUM_CTX` to override defaults. Set `HYBRID_AI_HUB_TOKEN` in your process environment only if you prefer that to the hidden prompt.

## What it does and does not do

Each ask makes one Gemini draft request through the queue, runs one local Qwen request, then makes a second Gemini request to compare and synthesize the drafts. This uses both models concurrently for the first pass and may use more Gemini quota than a single-model answer. It combines their reasoning; it does not merge model weights or add GPU/CPU capacity to Qwen.

The Hub source in this branch also fixes its Gemini REST path from `/v1beta1/` to `/v1beta/`, the path documented for the Gemini API's `generateContent` method. That source change is a review candidate and is not deployed to Cloudflare. The local client is therefore not ready for a successful end-to-end ask until the Hub fix is reviewed and deployed. No Cloudflare production settings or secrets were changed.
