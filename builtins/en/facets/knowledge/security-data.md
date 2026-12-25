# Data and Sensitive Information Security Knowledge

## Applicability

Apply when a change affects credentials, personal or protected data, logs, errors, responses, artifacts, repository content, or cryptographic material.

## Exposure Boundaries

Source data and derived values can be stored or displayed independently. Trace actual destinations and read paths to determine whether source access controls also cover derived values. Format validation and length limits can leave sensitive content intact. For a finding of unauthorized exposure, identify who can read which information.

| Condition | Exposure and impact to verify |
|-----------|-------------------------------|
| A password, token, API key, session value, or authentication header reaches logs or artifacts | Determine who can read the destination and what access the credential grants |
| A request, object, exception, or serialized value is emitted as a whole | Establish which sensitive fields are included and which unauthorized observer receives them |
| Internal paths, queries, stacks, or another resource's content reach a response | Identify the caller and whether the disclosed information or data is protected from that caller |
| A value that may contain personal information is displayed, stored, or sent | Check the purpose, minimum necessary content, audience, and retention at each destination, including analytics services and AI inputs |
| A secret or protected file is committed to a repository | Identify who can read the repository or downstream artifact and what capability or data becomes available |

Masking and exclusion are effective only when they cover the actual serialization path. A disabled log level changes exposure only when deployment and configuration prevent the value from reaching outputs available to unauthorized observers.

## Cryptographic Material and Semantics

For algorithms, keys, nonces, transport protection, and hashes, identify the protected property, attacker capability, runtime or protocol semantics, and concrete loss of confidentiality or integrity. A deprecated name alone does not establish impact; a hardcoded key, repeated nonce, or unprotected transport can establish impact when the relevant actor and observation or modification path are reachable.
