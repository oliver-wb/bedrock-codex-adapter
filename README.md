# Bedrock for Codex on macOS

## Setup

You'll need Git, Node.js 22+, Python 3.11+ and an AWS profile with Bedrock access. Sign in to Codex, quit ChatGPT, then run this in Terminal.

```sh
git clone https://github.com/oliver-wb/bedrock-codex-adapter.git
cd bedrock-codex-adapter
./install.sh --activate
```

Enter your AWS profile and region. Reopen ChatGPT, start a new chat and choose a model marked **· Bedrock**.

## Bedrock speeds

Tested in `us-east-1` on 13 December 2026. Availability may vary by account and region.

| Model | Standard | Fast | Ultrafast |
| --- | :---: | :---: | :---: |
| GPT-6.3 Astra | ✅ | ❌ | ❌ |
| GPT-6.2 Sol | ✅ | ❌ | ❌ |
| GPT-6.2 Astra | ✅ | ❌ | ✅ |
| GPT-6.1 Terra | ✅ | ❌ | ❌ |
| GPT-6.1 Sol | ✅ | ❌ | ✅ |
| GPT-6 Astra | ✅ | ❌ | ✅ |
| GPT-6 Sol | ✅ | ❌ | ❌ |
| GPT-6 Luna | ✅ | ❌ | ❌ |
| GPT-5.6 Sol | ✅ | ❌ | ❌ |
| GPT-5.6 Terra | ✅ | ❌ | ❌ |
| GPT-5.6 Luna | ✅ | ❌ | ❌ |
