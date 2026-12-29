**Check confidentiality at each destination**

When a requirement displays, stores, or sends a value, including through configuration, perform these checks.

1. Trace the output back to its source. Identify a concrete kind of personal or confidential information that could survive storage, generation, or transformation. Stop if input constraints or transformations exclude sensitive content.
2. Check the purpose and audience at each destination. Access to the source alone does not establish who can read the derived output.
3. When a concrete data path can carry sensitive information, apply any rule that prohibits the output itself. For example, the `coding` policy prohibits logging an entire request or DTO without redaction when it could carry sensitive fields, even when the audience is unknown.
4. For outputs that pass the prohibition check, always raise a question in the final response if permission depends on the destination's purpose or audience and that detail remains unclear, even for an explicit requirement. Give one concrete example of personal or confidential information the source could contain and trace it to the destination. Naming the source field alone is insufficient. Ask who may see it and whether it may be included. Preserve the requested behavior and avoid claiming an unverified exposure as a defect.
