// Runs before each test file: point the DB at memory so tests never touch real data.
process.env.AGENT_DB = ":memory:";
process.env.AGENT_WORKTREE_ROOT = "/tmp/agent-city-test-worktrees";
process.env.NODE_ENV = "test";
process.env.AGENT_TEST_BACKEND = "ollama";
process.env.OLLAMA_HOST = process.env.OLLAMA_HOST ?? "http://127.0.0.1:11434";
delete process.env.DEEPSEEK_API_KEY;
process.env.DEEPSEEK_BASE_URL = "http://127.0.0.1:1/deepseek-disabled-in-tests";
