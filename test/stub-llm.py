"""A minimal Anthropic-Messages-compatible SSE stub for a DSH headless smoke test.

DSH's Messages transport expects a `text/event-stream` response. The first turn
answers with a tool_use block for `eval_report`; later turns end the turn with
text. That is enough for the harness to run a real turn, execute the plugin's
tool, and finish the session.

Usage: python stub-llm.py [port]
"""
import json
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8731
STATE = {"turns": 0, "tools_seen": []}


def sse(event, data):
    return f"event: {event}\ndata: {json.dumps(data)}\n\n".encode()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            request = json.loads(raw or b"{}")
        except Exception:
            request = {}

        tools = [t.get("name") for t in request.get("tools", [])]
        STATE["tools_seen"].append(tools)
        print(f"[stub] POST {self.path} n_tools={len(tools)} eval_report={'eval_report' in tools}", flush=True)

        # Echo back any tool result the harness sent, so a smoke test can see
        # what the plugin's tool actually returned.
        for message in request.get("messages", []):
            content = message.get("content")
            if not isinstance(content, list):
                continue
            for block in content:
                if isinstance(block, dict) and block.get("type") == "tool_result":
                    print(f"[stub] tool_result for {block.get('tool_use_id')}: "
                          f"{json.dumps(block.get('content'))[:800]}", flush=True)

        STATE["turns"] += 1
        first = STATE["turns"] == 1

        if first:
            content = [{
                "type": "tool_use",
                "id": "toolu_stub_1",
                "name": "eval_report",
                "input": {"action": "score"},
            }]
            stop_reason = "tool_use"
        else:
            content = [{"type": "text", "text": "eval_report ran; smoke test finished."}]
            stop_reason = "end_turn"

        message_start = {
            "type": "message_start",
            "message": {
                "id": f"msg_stub_{STATE['turns']}",
                "type": "message",
                "role": "assistant",
                "model": request.get("model", "deepseek-flash"),
                "content": [],
                "stop_reason": None,
                "stop_sequence": None,
                "usage": {"input_tokens": 10, "output_tokens": 0},
            },
        }

        chunks = [sse("message_start", message_start)]
        for index, block in enumerate(content):
            chunks.append(sse("content_block_start", {
                "type": "content_block_start", "index": index, "content_block": block,
            }))
            if block["type"] == "text":
                chunks.append(sse("content_block_delta", {
                    "type": "content_block_delta", "index": index,
                    "delta": {"type": "text_delta", "text": block["text"]},
                }))
            chunks.append(sse("content_block_stop", {"type": "content_block_stop", "index": index}))

        chunks.append(sse("message_delta", {
            "type": "message_delta",
            "delta": {"stop_reason": stop_reason, "stop_sequence": None},
            "usage": {"output_tokens": 10},
        }))
        chunks.append(sse("message_stop", {"type": "message_stop"}))

        body = b"".join(chunks)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        print(f"[stub] GET {self.path}", flush=True)
        payload = json.dumps({"data": [{"id": "deepseek-flash", "type": "model"}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


if __name__ == "__main__":
    print(f"[stub] listening on 127.0.0.1:{PORT}", flush=True)
    HTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
