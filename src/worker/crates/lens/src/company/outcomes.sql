, outcome_status AS (
    SELECT Source, ExternalId, Status FROM lens_outcomes FINAL
), outcome_found AS (
    SELECT l.TraceRef AS found_ref,
           groupUniqArray((l.Source, l.ExternalId, ifNull(o.Status, 'open') = 'completed')) AS found
    FROM (SELECT TraceRef, Source, ExternalId FROM lens_outcome_links FINAL
          WHERE TraceRef IN (SELECT ref FROM scored WHERE notEmpty(ref))) AS l
    LEFT JOIN outcome_status AS o ON l.Source = o.Source AND l.ExternalId = o.ExternalId
    GROUP BY l.TraceRef
), outcome_rows AS (
    SELECT s.session AS session, s.spend AS spend, s.team_label AS team_label, s.user_label AS user_label,
           s.model_label AS model_label, s.work AS work, s.day AS day, f.found AS found
    FROM scored AS s LEFT JOIN outcome_found AS f ON s.ref = f.found_ref
), outcome_facets AS (
    SELECT facet.1 AS dim, facet.2 AS label, session AS row_session, spend AS row_spend,
           arrayFilter(x -> facet.1 != 'sources' OR x.1 = facet.2, found) AS matched
    FROM outcome_rows
    ARRAY JOIN arrayConcat(
        [('totals', ''), ('teams', team_label), ('users', user_label), ('models', model_label), ('work', work), ('days', day)],
        arrayMap(x -> ('sources', x), arrayDistinct(arrayMap(x -> x.1, found)))) AS facet
)
SELECT dim, label,
       sum(row_spend) AS spend,
       uniqExactIf(row_session, notEmpty(row_session)) AS sessions,
       uniqExactIf(row_session, notEmpty(row_session) AND notEmpty(matched)) AS outcome_sessions,
       sumIf(row_spend, notEmpty(matched)) AS outcome_spend,
       uniqExactArray(arrayMap(x -> (x.1, x.2), matched)) AS outcomes,
       uniqExactArray(arrayMap(x -> (x.1, x.2), arrayFilter(x -> x.3, matched))) AS completed
FROM outcome_facets
GROUP BY dim, label
ORDER BY dim, spend DESC, label
SETTINGS output_format_json_quote_64bit_integers=0
