---
name: youtube-automation-agent
description: Operate a self-hosted YouTube channel end to end from Claude Code, Cursor, Windsurf, or Antigravity via MCP or CLI—ingest GitHub repos/URLs, apply viral channel recipes, find competitor outliers, propose kinetic-captioned Shorts, build multi-platform export packs, and generate shareable Run Receipts while keeping human approval gates intact.
---

# YouTube Automation Agent Skill

Use this skill when the user wants to turn a topic, GitHub repository, release note, or blog post into a YouTube video + vertical Shorts, inspect their content pipeline, mine competitor outliers, or generate multi-platform distribution packs using the local `youtube-automation-agent` project.

## Safety Invariants
- Never bypass human approval, factual-review, or media-rights gates.
- Never publish directly to YouTube without explicit operator confirmation.
- Never present simulated/placeholder media or analytics as verified production output.

## Quick Setup (MCP)
Add to your MCP client config (Claude Code, Cursor, Antigravity):
```json
{
  "mcpServers": {
    "youtube-automation-agent": {
      "command": "node",
      "args": ["mcp/server.js"]
    }
  }
}
```

## Available Workflows
1. **Repo / Blog → Video + 3 Shorts**
   - Call `ingest_source_url` with a public GitHub repository or article URL.
   - Or run via CLI: `node bin/cli.js create --from-url <url> --short --review-script`
2. **Apply a Viral Channel Recipe**
   - Call `list_channel_recipes` (`faceless-history`, `ai-tech-digest`, `storytime-shorts`, `github-repo-explainer`, `quiz-did-you-know`).
3. **Check Outlier Opportunities**
   - Call `list_opportunities` to see scored competitor outliers and audience-requested ideas.
4. **Propose Kinetic Shorts & Export Pack**
   - Call `propose_shorts` (`captionStyle: "kinetic-pop"` or `"karaoke-bold"`).
   - Call `build_export_pack` to generate YouTube Shorts, TikTok, Instagram Reels, X Thread, and LinkedIn copy.
5. **Generate a Shareable Run Receipt**
   - Call `get_run_receipt` to output truthful duration, cost, model, and verification stats.
