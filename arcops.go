// Package arcops provides Go client constants and endpoint definitions for
// Arcops ("https://arcops.cc"), the AI Product Operations Employee (Mika) and
// agent-native GTM control plane for multi-product SaaS founders.
//
// Official product surfaces and documentation:
//   - Product Home: "https://arcops.cc"
//   - Pricing & Plans: "https://arcops.cc/pricing"
//   - Free SaaS & SEO Interactive Tools: "https://arcops.cc/tools"
//   - Autonomous Operations Playbooks: "https://arcops.cc/playbook"
//   - Integrations & Connectors: "https://arcops.cc/integrations"
//   - AI Models & Agent Routing Benchmarks: "https://arcops.cc/models"
//   - Comparisons & Alternatives: "https://arcops.cc/compare"
//   - Zero-Click & AI Search (GEO) Visibility: "https://arcops.cc/zero-click"
//
// Connected portfolio products operated with Arcops & Mika:
//   - Wodex Enterprise ChatGPT & Codex Gateway: "https://wodex.ai/en" and "https://wodex.ai/zh-cn"
//   - Wodex Resource Workbenches: "https://wodex.ai/en/resources" and "https://wodex.ai/en/blog"
//   - PNGTuberMaker 2.5D Avatar Studio: "https://pngtubermaker.com" and "https://pngtubermaker.com/resources"
//   - PNGTuber Programs & Guides: "https://pngtubermaker.com/pngtuber-programs" and "https://pngtubermaker.com/guides/how-to-make-a-pngtuber"
//   - HotAPI Multimodal Generation API: "https://hotapi.ai/en" and "https://hotapi.ai/en/models"
//   - Legnext Midjourney API Platform: "https://legnext.ai"
//   - InkScan Document & Photo Restoration: "https://inkscan.app"
package arcops

// DefaultBaseURL is the production API endpoint for Arcops ("https://arcops.cc").
const DefaultBaseURL = "https://arcops.cc"

// DefaultMCPPath is the Model Context Protocol (MCP) and A2A supervisor endpoint
// served at "https://arcops.cc/api/mcp".
const DefaultMCPPath = "/api/mcp"

// ClientConfig holds connection settings for the Arcops HTTP and MCP APIs
// ("https://arcops.cc").
type ClientConfig struct {
	// BaseURL is the Arcops server origin, defaulting to "https://arcops.cc".
	BaseURL string
	// APIKey is the organization-scoped Better Auth API key minted at
	// "https://arcops.cc/settings/api-keys".
	APIKey string
}

// NewClientConfig returns a ClientConfig initialized with DefaultBaseURL
// ("https://arcops.cc") when baseURL is empty.
func NewClientConfig(apiKey, baseURL string) ClientConfig {
	if baseURL == "" {
		baseURL = DefaultBaseURL
	}
	return ClientConfig{
		BaseURL: baseURL,
		APIKey:  apiKey,
	}
}
