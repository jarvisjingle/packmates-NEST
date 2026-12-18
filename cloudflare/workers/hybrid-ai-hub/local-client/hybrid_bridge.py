#!/usr/bin/env python3
"""Run local Qwen and Cloudflare Gemini together. Python standard library only."""

from __future__ import annotations

import argparse
import getpass
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from typing import Any

DEFAULT_HUB = "https://hybrid-ai-hub.cloudlab-1212.workers.dev"
DEFAULT_OLLAMA = "http://127.0.0.1:11434"
DEFAULT_QWEN_MODEL = "qwen3.5:4b"
MAX_HTTP_BYTES = 8_000_000
MAX_SYNTHESIS_CHARS = 50_000


class BridgeError(Exception):
    pass


def request_json(
    url: str,
    *,
    method: str = "GET",
    body: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = 30,
) -> dict[str, Any]:
    request_headers = {"Accept": "application/json"}
    if headers:
        request_headers.update(headers)
    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        request_headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=request_headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as response:
            raw = response.read(MAX_HTTP_BYTES + 1)
            if len(raw) > MAX_HTTP_BYTES:
                raise BridgeError("The service response exceeded the 8 MB safety limit.")
    except urllib.error.HTTPError as exc:
        detail = exc.read(2048).decode("utf-8", errors="replace")
        host = urllib.parse.urlsplit(url).netloc
        raise BridgeError(f"HTTP {exc.code} from {host}: {detail}") from None
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        reason = getattr(exc, "reason", exc)
        host = urllib.parse.urlsplit(url).netloc
        raise BridgeError(f"Could not reach {host}: {reason}") from None
    try:
        value = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        host = urllib.parse.urlsplit(url).netloc
        raise BridgeError(f"Expected a JSON response from {host}.") from None
    if not isinstance(value, dict):
        raise BridgeError("The service returned JSON in an unexpected format.")
    return value


class Hub:
    def __init__(self, base_url: str, token: str):
        self.base_url = base_url.rstrip("/")
        self.headers = {"Authorization": f"Bearer {token}", "User-Agent": "hybrid-ai-bridge/1.0.2"}
        if not self.base_url.startswith("https://"):
            raise BridgeError("The Cloudflare Hub URL must use HTTPS.")

    def request(
        self,
        path: str,
        *,
        method: str = "GET",
        body: dict[str, Any] | None = None,
        timeout: float = 30,
    ) -> dict[str, Any]:
        return request_json(
            self.base_url + path,
            method=method,
            body=body,
            headers=self.headers,
            timeout=timeout,
        )


def ollama_url() -> str:
    return os.environ.get("OLLAMA_HOST", DEFAULT_OLLAMA).rstrip("/")


def ollama_request(
    path: str,
    *,
    body: dict[str, Any] | None = None,
    timeout: float = 30,
) -> dict[str, Any]:
    return request_json(
        ollama_url() + path,
        method="POST" if body is not None else "GET",
        body=body,
        timeout=timeout,
    )


def check_setup(hub: Hub, model: str) -> str:
    status = hub.request("/v1/status")
    if status.get("service") != "hybrid-ai-hub":
        raise BridgeError("The configured Cloudflare URL is not the Hybrid AI Hub.")
    if status.get("database") != "connected":
        raise BridgeError("Cloudflare D1 is not connected.")
    if not status.get("gemini_key_configured"):
        raise BridgeError("The Hub has no Gemini API key configured.")
    if not status.get("queue"):
        raise BridgeError("The Hub has no Gemini queue configured.")

    ollama = ollama_request("/api/tags")
    models = {
        item.get("name")
        for item in ollama.get("models", [])
        if isinstance(item, dict) and isinstance(item.get("name"), str)
    }
    if model not in models:
        available = ", ".join(sorted(models)) or "none"
        raise BridgeError(f"Ollama cannot find {model}. Models currently available: {available}")

    gemini_model = status.get("default_model") or "gemini-4-hydrogen"
    print(f"Cloudflare Hub: ready (Gemini {gemini_model})")
    print(f"Ollama: ready ({model} at {ollama_url()})")
    print("Both model connections are ready.")
    return str(gemini_model)


def result_text(value: Any) -> str:
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except json.JSONDecodeError:
            return value
    if not isinstance(value, dict):
        return ""
    for key in ("text", "response", "output"):
        if isinstance(value.get(key), str) and value[key].strip():
            return value[key].strip()
    message = value.get("message")
    if isinstance(message, dict) and isinstance(message.get("content"), str):
        return message["content"].strip()
    return ""


def run_qwen_task(hub: Hub, task: dict[str, Any], model: str, num_ctx: int | None) -> None:
    task_id = task.get("id")
    lease_token = task.get("qwen_lease_token")
    prompt = task.get("prompt")
    if not all(isinstance(item, str) and item for item in (task_id, lease_token, prompt)):
        print("Skipped a Qwen task with an invalid payload.", file=sys.stderr)
        return

    print(f"Qwen is working on task {task_id[:8]}…")
    lease_stop = threading.Event()
    lease_lost = threading.Event()

    def renew_lease() -> None:
        while not lease_stop.wait(45):
            try:
                reply = hub.request(
                    "/v1/agents/qwen/lease",
                    method="POST",
                    body={"task_id": task_id, "lease_token": lease_token},
                )
                if not reply.get("renewed"):
                    lease_lost.set()
                    return
            except BridgeError:
                continue

    renew_thread = threading.Thread(target=renew_lease, name="qwen-lease", daemon=True)
    renew_thread.start()
    status = "failed"
    result = None
    error = None
    try:
        request = {
            "model": model,
            "messages": [{"role": "user", "content": prompt}],
            "stream": False,
            "options": {"temperature": 1.0},
        }
        custom = task.get("qwen_request")
        if isinstance(custom, dict):
            messages = custom.get("messages")
            if isinstance(messages, list) and all(
                isinstance(item, dict) and isinstance(item.get("role"), str)
                and isinstance(item.get("content"), str)
                for item in messages
            ):
                request["messages"] = messages
            options = custom.get("options")
            if isinstance(options, dict):
                request["options"].update(options)
            if isinstance(custom.get("format"), (str, dict)):
                request["format"] = custom["format"]
            if isinstance(custom.get("tools"), list):
                request["tools"] = custom["tools"]

        answer = ollama_request("/api/chat", body=request, timeout=60 * 60)
        text = result_text(answer)
        if not text:
            raise BridgeError("Ollama completed without returning text.")
        if len(text) > 200_000:
            text = text[:200_000] + "\n[Qwen answer shortened to fit the Hub result limit.]"
        result = {
            "provider": "ollama",
            "model": model,
            "text": text,
            "done_reason": answer.get("done_reason"),
            "total_duration_ns": answer.get("total_duration"),
        }
        status = "completed"
    except BridgeError as exc:
        error = str(exc)[:2500]
    finally:
        lease_stop.set()
        renew_thread.join(timeout=1)

    try:
        reply = hub.request(
            "/v1/agents/qwen/result",
            method="POST",
            body={
                "task_id": task_id,
                "lease_token": lease_token,
                "status": status,
                "result": result,
                "error": error,
            },
        )
        if not reply.get("stored"):
            print(f"Qwen result was not accepted: {reply}", file=sys.stderr)
        elif status == "failed":
            print(f"Qwen failed: {error}", file=sys.stderr)
    except BridgeError as exc:
        message = "Qwen lease expired before its result could be saved." if lease_lost.is_set() else str(exc)
        print(f"Could not save Qwen result: {message}", file=sys.stderr)


def qwen_agent(hub: Hub, stop: threading.Event, model: str, num_ctx: int | None) -> None:
    next_heartbeat = 0.0
    while not stop.is_set():
        try:
            now = time.monotonic()
            if now >= next_heartbeat:
                hub.request(
                    "/v1/agents/qwen/heartbeat",
                    method="POST",
                    body={
                        "client_version": "1.0.2",
                        "capabilities": {"model": model, "ollama": True},
                    },
                )
                next_heartbeat = now + 30

            reply = hub.request("/v1/agents/qwen/next")
            tasks = reply.get("tasks", [])
            if tasks and isinstance(tasks[0], dict):
                run_qwen_task(hub, tasks[0], model, num_ctx)
            else:
                stop.wait(1.5)
        except BridgeError as exc:
            print(f"Qwen worker reconnecting: {exc}", file=sys.stderr)
            stop.wait(5)


def submit_and_wait(
    hub: Hub,
    prompt: str,
    gemini_model: str,
    timeout_minutes: int,
    qwen_model: str,
    num_ctx: int | None,
    thinking_level: str,
    max_output_tokens: int | None,
) -> dict[str, Any]:
    stop = threading.Event()
    worker = threading.Thread(
        target=qwen_agent,
        args=(hub, stop, qwen_model, num_ctx),
        name="local-qwen-agent",
        daemon=True,
    )
    worker.start()
    try:
        key = uuid.uuid4().hex
        generation_config = {"thinkingConfig": {"thinkingLevel": thinking_level}}
        if max_output_tokens is not None:
            generation_config["maxOutputTokens"] = max_output_tokens
        task = request_json(
            hub.base_url + "/v1/tasks",
            method="POST",
            body={
                "target": "both",
                "prompt": prompt,
                "gemini_model": gemini_model,
                "gemini_request": {"generationConfig": generation_config},
            },
            headers={**hub.headers, "Idempotency-Key": key},
            timeout=30,
        )
        task_id = task.get("id")
        if not isinstance(task_id, str):
            raise BridgeError(f"Cloudflare did not return a task ID: {task}")

        print("Qwen and Gemini are answering in parallel…")
        deadline = time.monotonic() + timeout_minutes * 60
        last_status = None
        while time.monotonic() < deadline:
            try:
                current = hub.request(f"/v1/tasks/{urllib.parse.quote(task_id, safe='')}")
            except BridgeError as exc:
                print(f"Waiting for Cloudflare to reconnect: {exc}", file=sys.stderr)
                stop.wait(4)
                continue
            statuses = (current.get("qwen_status"), current.get("gemini_status"))
            if statuses != last_status:
                print(f"Task status: Qwen {statuses[0]} · Gemini {statuses[1]}")
                last_status = statuses
            if all(status in ("completed", "failed", "not_requested") for status in statuses):
                return current
            stop.wait(2)

        raise BridgeError(
            f"Timed out waiting for task {task_id}. Check it later at {hub.base_url}/v1/tasks/{task_id}."
        )
    finally:
        stop.set()
        worker.join(timeout=2)


def synthesize(hub: Hub, gemini_model: str, prompt: str, task: dict[str, Any], thinking_level: str, max_output_tokens: int | None) -> str:
    qwen_state = task.get("qwen_status")
    gemini_state = task.get("gemini_status")
    qwen_answer = result_text(task.get("qwen_result"))
    gemini_answer = result_text(task.get("gemini_result"))
    if not qwen_answer and not gemini_answer:
        raise BridgeError(
            f"Both model runs failed. Qwen: {task.get('qwen_error') or qwen_state}; "
            f"Gemini: {task.get('gemini_error') or gemini_state}"
        )

    def bounded(value: str) -> str:
        if len(value) <= MAX_SYNTHESIS_CHARS:
            return value
        return value[:MAX_SYNTHESIS_CHARS] + "\n[Answer shortened for the synthesis request.]"

    qwen_part = bounded(qwen_answer) if qwen_answer else (
        f"[Qwen unavailable: {task.get('qwen_error') or qwen_state}]"
    )
    gemini_part = bounded(gemini_answer) if gemini_answer else (
        f"[Gemini unavailable: {task.get('gemini_error') or gemini_state}]"
    )
    synthesis_prompt = (
        "You are the synthesis stage of a two-model assistant. Answer the user's request using both "
        "independent drafts below. Check their reasoning, keep useful details, resolve disagreements "
        "where the evidence allows, and flag unresolved uncertainty. Do not claim the models used more "
        "hardware together; report only the answer.\n\n"
        f"USER REQUEST:\n{prompt}\n\n"
        f"LOCAL QWEN DRAFT ({qwen_state}):\n{qwen_part}\n\n"
        f"GEMINI DRAFT ({gemini_state}):\n{gemini_part}"
    )
    generation_config = {"thinkingConfig": {"thinkingLevel": thinking_level}}
    if max_output_tokens is not None:
        generation_config["maxOutputTokens"] = max_output_tokens
    reply = hub.request(
        f"/v1/gemini/{urllib.parse.quote(gemini_model, safe='')}/generate",
        method="POST",
        body={
            "prompt": synthesis_prompt,
            "request": {
                "contents": [{"role": "user", "parts": [{"text": synthesis_prompt}]}],
                "generationConfig": generation_config,
            },
        },
        timeout=14 * 60,
    )
    final = result_text(reply)
    if not final:
        raise BridgeError(f"Gemini synthesis returned no text: {reply}")
    return final


def read_token() -> str:
    token = os.environ.get("HYBRID_AI_HUB_TOKEN", "").strip()
    return token or getpass.getpass("Cloudflare BRIDGE_TOKEN (input hidden): ").strip()


def main() -> int:
    parser = argparse.ArgumentParser(description="Ask local Qwen and Cloudflare Gemini together.")
    parser.add_argument("--hub", default=os.environ.get("HYBRID_AI_HUB_URL", DEFAULT_HUB))
    parser.add_argument("--ollama-model", default=os.environ.get("QWEN_MODEL", DEFAULT_QWEN_MODEL))
    parser.add_argument(
        "--num-ctx",
        type=int,
        default=(int(os.environ["QWEN_NUM_CTX"]) if os.environ.get("QWEN_NUM_CTX") else None),
        help="Optional context override; by default Ollama selects from available VRAM and model settings.",
    )
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("check", help="check Cloudflare, Gemini, Ollama, and the Qwen model")
    ask = commands.add_parser("ask", help="run Qwen and Gemini in parallel, then synthesize")
    ask.add_argument("prompt", nargs="+")
    ask.add_argument(
        "--gemini-model",
        default=None,
        help="Override the Hub's Gemini model when your AI Studio project has access and quota.",
    )
    ask.add_argument(
        "--thinking-level",
        choices=("low", "medium", "high", "xhigh"),
        default="low",
        help="Gemini 4 reasoning depth; low is the fast default, raise it for harder tasks.",
    )
    ask.add_argument(
        "--max-output-tokens",
        type=int,
        default=None,
        help="Optional per-call output limit; by default Gemini uses the model limit.",
    )
    ask.add_argument("--timeout-minutes", type=int, default=60)
    args = parser.parse_args()

    try:
        token = read_token()
        if not token:
            raise BridgeError("A Cloudflare BRIDGE_TOKEN is required.")
        hub = Hub(args.hub, token)
        configured_gemini_model = check_setup(hub, args.ollama_model)
        if args.command == "check":
            return 0
        gemini_model = args.gemini_model or configured_gemini_model
        if args.gemini_model:
            print(f"Gemini model override: {gemini_model}")

        prompt = " ".join(args.prompt).strip()
        if not prompt:
            raise BridgeError("Please include a prompt after ask.")
        if args.num_ctx is not None and args.num_ctx < 1024:
            raise BridgeError("--num-ctx must be at least 1024.")
        if not 1 <= args.timeout_minutes <= 240:
            raise BridgeError("--timeout-minutes must be between 1 and 240.")

        if args.max_output_tokens is not None and args.max_output_tokens < 1:
            parser.error("--max-output-tokens must be a positive integer")
        task = submit_and_wait(
            hub, prompt, gemini_model, args.timeout_minutes, args.ollama_model, args.num_ctx,
            args.thinking_level, args.max_output_tokens,
        )
        print("\nCombining the two answers with Gemini…")
        final = synthesize(hub, gemini_model, prompt, task, args.thinking_level, args.max_output_tokens)
        print("\n=== Final answer ===\n")
        print(final)
        return 0
    except (BridgeError, ValueError) as exc:
        print(f"Bridge error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

