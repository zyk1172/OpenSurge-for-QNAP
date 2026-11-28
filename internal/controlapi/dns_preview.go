package controlapi

import (
	"net"
	"net/url"
	"strings"

	"gopkg.in/yaml.v3"
)

func effectiveDNSPreview(rendered string) (string, []string, error) {
	var document yaml.Node
	if err := yaml.Unmarshal([]byte(rendered), &document); err != nil {
		return "", nil, err
	}
	if len(document.Content) == 0 {
		return "", nil, nil
	}
	root := document.Content[0]
	preview := &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}
	for _, key := range []string{"hosts", "dns"} {
		if value := profilePreviewMappingValue(root, key); value != nil {
			preview.Content = append(preview.Content, &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: key}, value)
		}
	}
	data, err := yaml.Marshal(preview)
	if err != nil {
		return "", nil, err
	}
	dns := profilePreviewMappingValue(root, "dns")
	var selfReferences []string
	for _, field := range []string{"default-nameserver", "nameserver", "fallback", "proxy-server-nameserver", "direct-nameserver", "nameserver-policy", "proxy-server-nameserver-policy"} {
		if dnsReferencesOwnListener(profilePreviewMappingValue(dns, field), 8) {
			selfReferences = append(selfReferences, field)
		}
	}
	return string(data), selfReferences, nil
}

// Only flag explicit endpoints that dial Mihomo's own loopback DNS listener.
// System and router resolvers may depend on DNS views or external forwarding.
func dnsReferencesOwnListener(node *yaml.Node, depth int) bool {
	if node == nil || depth == 0 {
		return false
	}
	switch node.Kind {
	case yaml.MappingNode:
		for i := 1; i < len(node.Content); i += 2 {
			if dnsReferencesOwnListener(node.Content[i], depth-1) {
				return true
			}
		}
	case yaml.SequenceNode:
		for _, value := range node.Content {
			if dnsReferencesOwnListener(value, depth-1) {
				return true
			}
		}
	case yaml.AliasNode:
		return dnsReferencesOwnListener(node.Alias, depth-1)
	case yaml.ScalarNode:
		value, _, _ := strings.Cut(strings.TrimSpace(node.Value), "#")
		if strings.Contains(value, "://") {
			endpoint, err := url.Parse(value)
			if err != nil {
				return false
			}
			value = endpoint.Host
		}
		host, port, err := net.SplitHostPort(value)
		return err == nil && port == "1053" && (host == "127.0.0.1" || strings.EqualFold(host, "localhost"))
	}
	return false
}
