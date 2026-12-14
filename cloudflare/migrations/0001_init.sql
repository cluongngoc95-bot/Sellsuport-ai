-- Cloudflare D1 Multi-Tenant Schema cho Vietnamese Voice RAG Copilot
-- Chạy local:  npm run d1:migrate:local
-- Chạy remote: npm run d1:migrate:remote

CREATE TABLE IF NOT EXISTS leads (
    tenant_id TEXT NOT NULL,
    lead_key TEXT NOT NULL,
    public_id TEXT NOT NULL,
    row_index INTEGER NOT NULL,
    normalized_phone TEXT NOT NULL DEFAULT '',
    contact_name TEXT NOT NULL DEFAULT '',
    company_name TEXT NOT NULL DEFAULT '',
    call_status TEXT NOT NULL DEFAULT 'Chưa gọi',
    data_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, lead_key)
);

CREATE INDEX IF NOT EXISTS idx_leads_tenant_row ON leads(tenant_id, row_index);
CREATE INDEX IF NOT EXISTS idx_leads_tenant_status ON leads(tenant_id, call_status);
CREATE INDEX IF NOT EXISTS idx_leads_tenant_phone ON leads(tenant_id, normalized_phone);

CREATE TABLE IF NOT EXISTS call_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id TEXT NOT NULL,
    lead_key TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_call_logs_tenant ON call_logs(tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS custom_battlecards (
    tenant_id TEXT PRIMARY KEY,
    cards_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS custom_context_items (
    tenant_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'general',
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    tags_json TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, item_id)
);
