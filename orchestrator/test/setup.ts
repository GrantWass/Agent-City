// Runs before each test file: point the DB at memory so tests never touch real data.
process.env.AGENT_CITY_DB = ":memory:";
