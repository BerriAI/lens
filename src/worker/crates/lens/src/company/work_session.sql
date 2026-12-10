(LlmCount + ToolCount > 0 OR
 (notEmpty(ifNull(RootName, '')) AND RootName NOT IN ('litellm_request', 'Failed Proxy Server Request')
  AND (notEmpty(ifNull(RootInput, '')) OR NOT match(RootName, '^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)( |$)'))))
