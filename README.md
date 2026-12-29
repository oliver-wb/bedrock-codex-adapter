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

## Astra and Sol throughput

Median output tokens per second (TPS) from three runs per setting on 29 December 2026. Both routes streamed the same 300-word writing prompt on a Mac mini. ChatGPT used the signed-in Codex API. Bedrock used the global route in `us-east-1`.

🟢 Bedrock throughput was over 50% higher than ChatGPT’s. 🔴 Bedrock throughput was over 50% lower. Smaller differences use plain text.

### Standard

| Model | Reasoning | ChatGPT TPS | Bedrock TPS | Bedrock difference |
| --- | --- | ---: | ---: | ---: |
| GPT-6.3 Astra | Medium | 45 | 61 | +35% |
| GPT-6.3 Astra | High | 46 | 49 | +5% |
| GPT-6.2 Astra | Medium | 32 | 44 | +36% |
| GPT-6.2 Astra | High | 46 | 105 | 🟢 +126% |
| GPT-6.2 Sol | Medium | 48 | 79 | 🟢 +66% |
| GPT-6.2 Sol | High | 48 | 146 | 🟢 +202% |
| GPT-6.1 Sol | Medium | 47 | 86 | 🟢 +84% |
| GPT-6.1 Sol | High | 47 | 102 | 🟢 +118% |

### Ultrafast requested

| Model | Reasoning | ChatGPT tier reported | ChatGPT TPS | Bedrock TPS | Bedrock difference |
| --- | --- | --- | ---: | ---: | ---: |
| GPT-6.3 Astra | Medium | Standard | 45 | Unavailable | — |
| GPT-6.3 Astra | High | Standard | 47 | Unavailable | — |
| GPT-6.2 Astra | Medium | Standard | 102 | 98 | -4% |
| GPT-6.2 Astra | High | Standard | 193 | 212 | +10% |
| GPT-6.2 Sol | Medium | Standard | 175 | Unavailable | — |
| GPT-6.2 Sol | High | Standard | 208 | Unavailable | — |
| GPT-6.1 Sol | Medium | Standard | 227 | 306 | +35% |
| GPT-6.1 Sol | High | Standard | 227 | 298 | +31% |

Both providers received an Ultrafast request. ChatGPT reported Standard on completion, so the percentages above compare the observed speeds **with Ultrafast selected**. A verified Ultrafast-to-Ultrafast percentage requires both providers to report Ultrafast.

TPS includes reasoning tokens and uses the full time from request to completion. The [individual runs](docs/benchmarks/astra-sol-2026-12-29.csv) include the requested tier, reported tier, token count and elapsed time.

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
