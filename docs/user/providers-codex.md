# Codex

Choose **Set up** on the Welcome page or **Settings → Providers → Codex → Sign in**. For another device, enable device code sign-in in ChatGPT security settings and enter the displayed code on the linked page. Alternatively choose **Use API key** or run `codex login` on the host.

## Use multiple accounts

Choose **Settings → Providers → Add provider → Codex** for a second CLI login. Sign in on the host using a fresh directory.

```bash
mkdir -p ~/.codex_personal
CODEX_HOME=~/.codex_personal codex login
```

| Instance       | Config folder | Account folder      |
| -------------- | ------------- | ------------------- |
| Codex Work     | `~/.codex`    | _(leave empty)_     |
| Codex Personal | `~/.codex`    | `~/.codex_personal` |

![Settings → Providers with a Codex instance selected; its Config folder and Account folder fields are highlighted](./images/provider-instance-card.webp)

- Both instances must share the same **Config folder**. Keep the account folder fresh—don't copy your full Codex home into it.
- The second account needs file-based credential storage (`auth.json`); see [OpenAI's credential storage guide](https://learn.chatgpt.com/docs/auth#credential-storage).
- Use a separate **Config folder** (no account folder) if you want completely isolated sessions.

To switch accounts mid-thread, pick another compatible Codex instance sharing the same **Config folder** from the model picker.

If an account is missing from the picker, compare the home paths in provider
settings. If two instances show the same unexpected account or models, check their
reported accounts, refresh provider status, and confirm the second instance has
its own shadow path and login. A shadow-home conflict usually means the directory
contains a copied Codex setup. Use a fresh shadow directory and sign in again.

## Connect a ChatGPT account

**Add provider → Codex → Connect a ChatGPT account instead** (**ChatGPT** on mobile) runs a separate copy without CLI features such as image generation, subagents and usage windows. If remote sign-in stalls, paste the full localhost redirect into the sign-in panel.

On web or desktop finish work before **Switch to Codex CLI → Switch**. Switching stops running threads and resumes from summaries. Check the CLI login first, especially on the main instance. **Switch back** reverses the choice.

## Subagent threads

When Codex delegates work, each subagent becomes a read-only child thread. Open
one from its link in the main chat or from the composer's **Subagents** menu,
which also shows the model when Codex reports it. A child thread links back to
its parent.

## Resume after usage limits

When native Codex stops on a usage limit and reports an exact reset time, T3 Code
continues the thread a few seconds after the reset. This is on by default; turn
**Resume after usage limits** off in **Settings → Threads** to choose each time.

Compatible API gateways do not expose an authoritative reset through Codex, so
generic gateway `429` errors do not trigger automatic continuation.

## Features and options

- **Persistent** reasoning can consume limits faster. T3 Code overrides `model_reasoning_effort` when you explicitly select a level.
- For supported accounts enable image generation in new sessions with `-c features.image_generation=true` in **Launch arguments**. For audio install and enable Sound and type `$sound`.
- For MCP OAuth select **Settings → Tools → Sign in**, approve in your browser and paste the redirect into **Finish sign-in**.
- `/feedback <description>` uploads the conversation and Codex logs to OpenAI.

## Use a compatible API gateway

Add or edit a Codex instance that uses an existing CLI login and enable
**Compatible API gateway** in its settings. ChatGPT accounts connected through
T3 Code use OpenAI's sharing connection. Set **Gateway base URL** to the gateway
origin or path prefix. T3 Code
adds `/v1` when Codex needs it and preserves an existing `/v1` suffix. The gateway
must support the Responses API.

T3 Code also requests a model catalog from the gateway. Leave **Model catalog
URL** empty to derive `/v1/models`, or enter the complete URL. Auto-detection
accepts Codex `models`, Anthropic `data`, and OpenAI `data` catalog shapes. Choose
an explicit format if detection selects the wrong one.

Enable **Image generation** if the gateway supports a Codex-compatible Images API.
This lets Codex use its built-in image generation tool through the gateway and is
off by default. It works independently of **Let Codex request the model catalog**.
Ask Codex to generate an image in a new thread after enabling it.

Enter the catalog credential in **API key** and choose bearer or `x-api-key`
authentication. Marked credentials stay in the provider's sensitive environment
storage and are not returned to web or mobile clients. A failed refresh keeps the
last successful cached catalog; without a cache, T3 Code uses Codex models and
manual custom models.

Under **Models**, you can inspect detected context, output, and reasoning metadata
or set manual overrides. Manual values take precedence over gateway and Codex
metadata. T3 Code passes the selected reasoning effort and the usable context
window to Codex. It does not substitute a model's larger theoretical maximum.

## OpenAI Chrome extension

Using your signed-in Chrome profile via [OpenAI's Chrome extension](https://learn.chatgpt.com/docs/chrome-extension) requires a browser connection for the Codex thread. For remote environments, forward the remote page's port or use a reachable URL—T3 Code's built-in preview browser uses its own separate session.
