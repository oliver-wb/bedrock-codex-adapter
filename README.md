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

Median output tokens per second (TPS) from [three runs per setting](docs/benchmarks/astra-sol-2026-12-29.csv) on 29 December 2026. Both routes streamed the same 300-word writing prompt on a Mac mini. ChatGPT used the signed-in Codex API. Bedrock used the global route in `us-east-1`.

🟢 Bedrock throughput was over 50% higher than ChatGPT’s. 🔴 Bedrock throughput was over 50% lower. Smaller differences use plain text.

<table>
<thead>
<tr><th rowspan="2">Model</th><th rowspan="2">Reasoning</th><th colspan="2">ChatGPT (TPS)</th><th colspan="2">Bedrock (TPS)</th><th colspan="2">Bedrock vs. ChatGPT</th></tr>
<tr><th>Standard</th><th>Ultrafast requested</th><th>Standard</th><th>Ultrafast</th><th>Standard difference</th><th>Ultrafast difference</th></tr>
</thead>
<tbody>
<tr><td>GPT-6.3 Astra</td><td>Medium</td><td>45</td><td>45</td><td>61</td><td>Unavailable</td><td>+35%</td><td>—</td></tr>
<tr><td>GPT-6.3 Astra</td><td>High</td><td>46</td><td>47</td><td>49</td><td>Unavailable</td><td>+5%</td><td>—</td></tr>
<tr><td>GPT-6.2 Astra</td><td>Medium</td><td>32</td><td>102</td><td>44</td><td>98</td><td>+36%</td><td>-4%</td></tr>
<tr><td>GPT-6.2 Astra</td><td>High</td><td>46</td><td>193</td><td>105</td><td>212</td><td>🟢 +126%</td><td>+10%</td></tr>
<tr><td>GPT-6.2 Sol</td><td>Medium</td><td>48</td><td>175</td><td>79</td><td>Unavailable</td><td>🟢 +66%</td><td>—</td></tr>
<tr><td>GPT-6.2 Sol</td><td>High</td><td>48</td><td>208</td><td>146</td><td>Unavailable</td><td>🟢 +202%</td><td>—</td></tr>
<tr><td>GPT-6.1 Sol</td><td>Medium</td><td>47</td><td>227</td><td>86</td><td>306</td><td>🟢 +84%</td><td>+35%</td></tr>
<tr><td>GPT-6.1 Sol</td><td>High</td><td>47</td><td>227</td><td>102</td><td>298</td><td>🟢 +118%</td><td>+31%</td></tr>
</tbody>
</table>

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
