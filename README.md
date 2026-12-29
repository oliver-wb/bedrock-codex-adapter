# Bedrock for Codex on macOS

## Setup

You'll need Git, Node.js 22+, Python 3.11+ and an AWS profile with Bedrock access. Sign in to Codex, quit ChatGPT, then run this in Terminal.

```sh
git clone https://github.com/oliver-wb/bedrock-codex-adapter.git
cd bedrock-codex-adapter
./install.sh --activate
```

Enter your AWS profile and region. Reopen ChatGPT and start a new chat.

**Start with GPT-6.2 Astra · Bedrock** if you want Ultrafast. GPT-6.3 Astra currently supports only Standard on the global Bedrock route in `us-east-1`.

Open the model picker and select **GPT-6.2 Astra · Bedrock**.

<img src="docs/images/model-picker.png" alt="Codex model picker with GPT-6.2 Astra · Bedrock checked" width="330">

Use the slider to choose reasoning effort. Here it’s set to **Medium**.

<img src="docs/images/reasoning-picker.png" alt="Reasoning slider set to Medium for GPT-6.2 Astra on Bedrock" width="330">

## Astra throughput

Median output tokens per second across three runs per setting, measured from a Mac mini on 29 December 2026 using the global Bedrock route in `us-east-1`.

| Model and speed | Medium reasoning | High reasoning |
| --- | ---: | ---: |
| GPT-6.2 Astra · Ultrafast | 122 | 222 |
| GPT-6.2 Astra · Standard | 45 | 96 |
| GPT-6.3 Astra · Standard | 63 | 68 |

Each request used the same 300-word writing prompt. TPS counts all Bedrock output tokens, including reasoning, over the full request time. 2 of the 18 runs reached the 1,400-token cap and are included.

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
