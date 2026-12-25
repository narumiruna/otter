-- Match expense_revision_snapshot in PostgreSQL migration 027. JSON merge
-- patch removes null fields from the expense, but not the outer receipt.
CREATE VIEW expense_snapshots AS
SELECT e.id, e.trip_id, e.created_at, e.version,
  json_object(
    'schemaVersion', 1,
    'expense', json_patch('{}', json_object(
      'id', e.id,
      'description', e.description,
      'amountMinor', e.amount_minor,
      'currency', e.currency,
      'category', e.category,
      'tags', json(e.tags),
      'visaExchangeRate', json(e.visa_exchange_rate),
      'exchangeRateBridge', json(e.exchange_rate_bridge),
      'exchangeRate', json(e.exchange_rate),
      'paidById', e.paid_by_id,
      'expenseDate', e.expense_date,
      'createdAt', e.created_at,
      'participantIds', json((
        SELECT nullif(json_group_array(ep.participant_id ORDER BY ep.position), '[]')
        FROM expense_participants ep WHERE ep.expense_id = e.id
      )),
      'participantShares', json((
        SELECT nullif(json_group_array(json_object(
          'participantId', ep.participant_id, 'shareMinor', ep.share_minor
        ) ORDER BY ep.position), '[]')
        FROM expense_participants ep WHERE ep.expense_id = e.id AND ep.share_minor IS NOT NULL
      ))
    )),
    'participants', json((
      SELECT json_group_array(json_object('id', p.id, 'name', p.name) ORDER BY p.id)
      FROM participants p WHERE p.trip_id = e.trip_id AND p.id IN (
        SELECT e.paid_by_id UNION ALL
        SELECT ep.participant_id FROM expense_participants ep WHERE ep.expense_id = e.id
      )
    )),
    'receipt', json((
      SELECT json_object('id', r.id, 'mimeType', r.mime_type)
      FROM receipt_attachments r WHERE r.expense_id = e.id
    ))
  ) AS snapshot
FROM expenses e;
