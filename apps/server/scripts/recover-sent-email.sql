-- Operator-only recovery of a plain-text, single-recipient Resend message.
-- Pipe a psql \set payload <base64 JSON> before this file via stdin. Use a
-- trusted send receipt and original body, never derive inputs from inbound mail.
-- Required keys: site, domain, thread, provider_id, sent_at, sender, recipient,
-- subject, body. Optional: name. Preview rolls back unless -v apply=1 is set.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '10s';
CREATE TEMP TABLE recovery ON COMMIT DROP AS
SELECT * FROM jsonb_to_record(convert_from(decode(:'payload','base64'),'UTF8')::jsonb)
 AS r(site int, domain text, thread int, provider_id uuid, sent_at timestamptz,
      sender text, recipient text, subject text, body text, name text);
DO $$
DECLARE
 r recovery%ROWTYPE;
 k text;
BEGIN
 SELECT * INTO STRICT r FROM recovery;
 k := 'import:resend:' || r.site || ':' || r.provider_id;
 PERFORM 1 FROM inbox_threads t JOIN sites s ON s.id=t.site_id
 JOIN email_receive_addresses a ON a.site_id=s.id AND a.org_id=s.org_id
 WHERE t.id=r.thread AND s.id=r.site AND s.domain=r.domain AND t.channel='email'
 AND a.address=r.sender AND a.status='active' AND a.desired_enabled
 AND split_part(r.sender,'@',2)=s.domain AND r.provider_id IS NOT NULL
 AND length(trim(r.body)) BETWEEN 1 AND 500000 AND length(trim(r.subject))>0
 AND EXISTS (SELECT 1 FROM inbox_messages m WHERE m.site_id=s.id AND m.thread_id=t.id
   AND m.direction='inbound' AND m.from_email=r.recipient AND m.to_emails_json ? r.sender
   AND m.received_at>=r.sent_at AND r.sent_at<=now()
   AND lower(regexp_replace(m.subject,'^((re|回复)[[:space:]]*[:：][[:space:]]*)+','','i'))=lower(r.subject))
 FOR UPDATE OF t;
 IF NOT FOUND THEN RAISE EXCEPTION 'No matching site, active alias and reply'; END IF;
 IF EXISTS (SELECT FROM inbox_messages WHERE external_id=k AND site_id=r.site AND thread_id=r.thread
  AND direction='outbound' AND from_email=r.sender AND to_emails_json=jsonb_build_array(r.recipient)
  AND body_text=r.body AND subject=r.subject AND received_at=r.sent_at) THEN
  RAISE NOTICE 'Already imported'; RETURN;
 END IF;
 IF EXISTS (SELECT FROM inbox_outbound_deliveries WHERE site_id=r.site AND provider='resend'
   AND provider_message_id=r.provider_id::text)
 OR EXISTS (SELECT FROM inbox_messages WHERE site_id=r.site AND direction='outbound'
   AND from_email=r.sender AND to_emails_json ? r.recipient AND subject=r.subject AND body_text=r.body)
 THEN RAISE EXCEPTION 'Possible existing outbound message'; END IF;
 INSERT INTO inbox_messages(site_id,thread_id,direction,external_id,from_email,from_name,
   to_emails_json,cc_emails_json,subject,snippet,body_text,received_at,channel_meta_json)
 VALUES(r.site,r.thread,'outbound',k,r.sender,r.name,jsonb_build_array(r.recipient),'[]',
   r.subject,left(r.body,200),r.body,r.sent_at,jsonb_build_object('source','resend_import','provider_id',r.provider_id));
END $$;
SELECT m.thread_id, m.id, m.direction, m.received_at FROM inbox_messages m JOIN recovery r
 ON m.site_id=r.site AND m.thread_id=r.thread ORDER BY m.received_at;
\if :{?apply}
\if :apply
COMMIT;
\else
ROLLBACK;
\endif
\else
ROLLBACK;
\endif

