package daemon

// CodeBuddyCLI resolves the same local command used by built-in tasks.
func CodeBuddyCLI() (string, bool) {
	return reresolveAgentCommand("codebuddy", envOrDefault("MULTICA_CODEBUDDY_PATH", "codebuddy"))
}
