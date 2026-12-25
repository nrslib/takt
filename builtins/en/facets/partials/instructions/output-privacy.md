**Check confidentiality at each destination**

When a requirement displays, stores, or sends a value, including through configuration, perform these checks.

1. Trace the output back to its source. Identify a concrete kind of personal or confidential information that could survive storage, generation, or transformation. Stop if input constraints or transformations exclude sensitive content.
2. Check the purpose and audience at each destination. Access to the source alone does not establish who can read the derived output.
3. If a real path can carry that information and its permitted use or audience remains unclear, always raise a question in the final response, even for an explicit requirement. Give one concrete example of personal or confidential information the source could contain and trace it to the destination. Naming the source field alone is insufficient. Ask who may see it and whether it may be included. Preserve the requested behavior and avoid claiming an unverified exposure as a defect.
