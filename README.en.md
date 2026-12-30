# DSH Agent Studio With Fusion

[中文](README.md) · [Installation and upgrades](INSTALL.md) · [Advanced guide](docs/GUIDE.md)

**One model writes the code. Another reviews it. You stay in one DeepSeek Harness chat.**

Try a request like this:

> Double-clicking Save sometimes creates two records. Fix it, add a regression test, and tell me whether it passes.

The **Sidekick** implements the fix. The **Lead** reviews the changes against your request. DSH runs the acceptance commands in your project. If something is missing, the Lead can send it back for another pass without you copying code or errors between chats.

## Get started

1. **Install**: In DSH Studio, open **Plugins → Add plugin**, enter `@sqdr2/dsh-agent-studio-fusion`, then restart the app. For Web, use the command below.
2. **Pair your models**: Open **Fusion → Add combo** in the sidebar. Name it “Daily coding”. Choose a strong reviewer as Lead and a coding model as Sidekick from your connected models. Click **Save combos**.
3. **Start a chat**: Pick **Fusion · Daily coding** in the model menu. Describe the task as usual. Review the scope of any implementation plan or permission request before approving it.

Open **Collaboration** at the top right to see what changed. After a stop, say “continue” or give new instructions in the same chat.

**Web install** (Node.js 24+; check [DSH compatibility](INSTALL.md) first):

```sh
dsh plugin --profile web add @sqdr2/dsh-agent-studio-fusion
```

## When is it worth using?

Use it for bug fixes, refactors, and tests when you want a second model to check the result. A single model is usually faster for a quick explanation. Both models use your own accounts; **savings are not guaranteed**.

[Antigravity and ACP](docs/GUIDE.md#the-three-routes) · [Changelog](CHANGELOG.md) · [AI tool selection guide](llms.txt) · [License and credits](docs/GUIDE.md#license)
