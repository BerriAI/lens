, sumMapIf([model],[model_calls], f.1='work' AND model_calls>0) AS calls_by_model
SELECT f.1 AS dim, f.2 AS label,
       sum(spend) AS spend, sum(input) AS input, sum(output) AS output, sum(cached) AS cached, sum(calls) AS calls, sum(priced) AS priced,
       uniqExact(session) AS sessions, uniqExactIf(ref, notEmpty(ref)) AS traces, uniqExact(user) AS users,
       sum(f.3) AS dollars, sumMap([team],[f.3]) AS team_dollars,
       groupUniqArrayIf(team, notEmpty(team) AND f.1='users') AS teams,
       arrayMax(arrayZip(calls_by_model.2,calls_by_model.1)).2 AS top_model,
       max(analyzed) AS updated, sum(best) AS savings, sum(metadata_best) AS metadata_savings
FROM scored ARRAY JOIN arrayConcat(
    [('totals','',0.),('teams',team_label,0.),('users',user_label,0.),('models',model_label,0.),('work',work,0.),('days',day,0.)],
    arrayMap(x -> ('signals',x,0.), flags),
    arrayFilter(x -> x.3>0, [('opportunities','failures',s_failures),('opportunities','pages',s_pages),('opportunities','cache',s_cache),
                             ('opportunities','batch',s_batch),('opportunities',concat('model:',alt),s_model)])) AS f
GROUP BY dim, label
SETTINGS output_format_json_quote_64bit_integers=0
