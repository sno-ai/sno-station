# Sno Memory for Gemini

Gives Google's coding agents, the Antigravity CLI (`agy`) and the Gemini CLI (`gemini`), the same
encrypted, local memory that Claude Code, Codex and Cursor use through Sno: a conversation starts
with what the repository already established, relevant memory arrives with each message, and what
the conversation settles is stored for the next one, whichever agent opens it.

## Get started

1. Follow the [memory service setup](https://github.com/sno-ai/sno-station/blob/main/docs/memory-setup.md).
2. Run `sno setup --harness gemini`. It sets up whichever of `agy` and `gemini` is installed:
   memory hooks beside any hooks other tools wrote, `sno` allowed to run without a prompt, and the
   `sno-mem-gemini` skill.
3. Open a conversation inside a git repository and try:

   ```bash
   sno memory doctor --harness gemini
   sno memory remember --harness gemini "Prefer tabs in this repository"
   sno memory recall --harness gemini "indentation"
   ```

A conversation outside a git repository reads and writes nothing.

## Under the hood

This package is the Gemini side only: hooks and the memory commands. The memory itself lives in
[`@snoai/memory`](https://www.npmjs.com/package/@snoai/memory), a local service on `127.0.0.1`
that owns the encrypted store.

## License

Licensed under [Apache-2.0](LICENSE).
