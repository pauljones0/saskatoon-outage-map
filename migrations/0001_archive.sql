-- Permanent outage archive schema (Saskatoon Light & Power, SaskPower, Community Reports)

CREATE TABLE IF NOT EXISTS geometries (
  geom_hash TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  area_key TEXT NOT NULL,
  min_lat REAL,
  min_lng REAL,
  max_lat REAL,
  max_lng REAL,
  polygons_json TEXT NOT NULL,
  first_seen INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS city_cases (
  serial TEXT PRIMARY KEY,
  desc TEXT NOT NULL DEFAULT '',
  planned INTEGER NOT NULL DEFAULT 0,
  first_seen INTEGER NOT NULL,
  out_ts INTEGER,
  restored_at INTEGER,
  vanished_at INTEGER,
  duration_min INTEGER,
  peak_cust INTEGER NOT NULL DEFAULT 0,
  last_cust INTEGER NOT NULL DEFAULT 0,
  cause TEXT NOT NULL DEFAULT '',
  last_status TEXT NOT NULL DEFAULT '',
  lat REAL,
  lng REAL,
  geom_hash TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_city_cases_out_ts ON city_cases(out_ts);
CREATE INDEX IF NOT EXISTS idx_city_cases_first_seen ON city_cases(first_seen);
CREATE INDEX IF NOT EXISTS idx_city_cases_desc ON city_cases(desc);

CREATE TABLE IF NOT EXISTS city_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  serial TEXT NOT NULL,
  ts INTEGER NOT NULL,
  out_time TEXT NOT NULL DEFAULT '',
  restore_time TEXT NOT NULL DEFAULT '',
  desc TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT '',
  planned INTEGER NOT NULL DEFAULT 0,
  init_cust INTEGER NOT NULL DEFAULT 0,
  cur_cust INTEGER NOT NULL DEFAULT 0,
  cause TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL DEFAULT '',
  geom_hash TEXT NOT NULL DEFAULT '',
  UNIQUE(serial, ts, cur_cust, status, geom_hash)
);
CREATE INDEX IF NOT EXISTS idx_city_events_ts ON city_events(ts);
CREATE INDEX IF NOT EXISTS idx_city_events_serial_ts ON city_events(serial, ts);

CREATE TABLE IF NOT EXISTS saskpower_incidents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  region TEXT NOT NULL,
  outage_id TEXT NOT NULL DEFAULT '',
  planned INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  duration_min INTEGER,
  update_count INTEGER NOT NULL DEFAULT 1,
  last_alert_updated TEXT NOT NULL DEFAULT '',
  last_alert_text TEXT NOT NULL DEFAULT '',
  geom_hash TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  UNIQUE(region, started_at)
);
CREATE INDEX IF NOT EXISTS idx_sp_inc_region_active ON saskpower_incidents(region, active);
CREATE INDEX IF NOT EXISTS idx_sp_inc_started_at ON saskpower_incidents(started_at);

CREATE TABLE IF NOT EXISTS saskpower_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  incident_id INTEGER,
  outage_id TEXT NOT NULL DEFAULT '',
  region TEXT NOT NULL,
  ts INTEGER NOT NULL,
  present INTEGER NOT NULL,
  planned INTEGER NOT NULL DEFAULT 0,
  restored INTEGER NOT NULL DEFAULT 0,
  alert_updated TEXT NOT NULL DEFAULT '',
  alert_text TEXT NOT NULL DEFAULT '',
  geom_hash TEXT NOT NULL DEFAULT '',
  UNIQUE(region, ts, present, alert_updated, alert_text)
);
CREATE INDEX IF NOT EXISTS idx_sp_ev_ts ON saskpower_events(ts);
CREATE INDEX IF NOT EXISTS idx_sp_ev_region_ts ON saskpower_events(region, ts);
CREATE INDEX IF NOT EXISTS idx_sp_ev_incident_ts ON saskpower_events(incident_id, ts);

CREATE TABLE IF NOT EXISTS community_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  kind TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_comm_rep_ts ON community_reports(ts);
