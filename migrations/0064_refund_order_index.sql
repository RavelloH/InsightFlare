-- Find the refunds of an order without reading every refund of the site.
-- Only @refund events are in this index.
CREATE INDEX idx_events_refund_order ON events(site_pk, json_extract(properties_json, '$.orderId')) WHERE event_name_id = -2;
