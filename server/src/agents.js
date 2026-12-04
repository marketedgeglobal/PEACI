// Allowlist of hub agent names to saved OpenAI agent IDs. The browser only ever sends the name.
export const AGENTS = Object.freeze({
  "mg-fisheries-officer": "agent_6b13097dafb08191a4c787771e8f1a1f",
  "mg-fishers-leader": "agent_6b13097e88bc819189fcaef1e679a2c5",
  "mg-mining-relations": "agent_6b13097f295881918040021d64e2a838",
  "my-park-manager": "agent_6b13097fd9cc81919299de518808e367",
  "my-sea-community-leader": "agent_6b130980ac248191aac42bae7a3c175b",
  "my-dive-operator": "agent_6b130981338081918c447a855afae0a4",
  "zm-forestry-officer": "agent_6b130981e9d081919477fe7423ee19e9",
  "zm-charcoal-chair": "agent_6b130982a8e0819197a40cfeb8b8f056",
  "zm-traditional-adviser": "agent_6b130983601c8191a4ed2515179d689a",
  "peaci-coach": "agent_6b13098406748191a125ea1f91eb6357",
  "strategy-stress-test": "agent_6b1309847d108191832a5a484eb2ffe9",
  "interview-notes-coder": "agent_6b13098516a48191a2c0824b2a1cbc7d",
  "survey-spreadsheet-analyser": "agent_6b130985c0848191b99c80bb659013c4",
  "conflict-sensitivity-peaci-adviser": "agent_6b130986641c8191be4e28053a3b6dbf"
});

export function agentIdFor(name) {
  return typeof name === "string" && Object.hasOwn(AGENTS, name) ? AGENTS[name] : null;
}
