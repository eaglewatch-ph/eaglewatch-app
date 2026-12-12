# Planted fixture for scripts/check-committed-pii.mjs. Every value is INVENTED.
# The self-test demands the exact counts in FIXTURE_EXPECTED (scripts/lib/committed-pii-matchers.mjs).

# pii-ok: invented control value, line above
above = "0917 000 0142"

same = "0917 000 0142"  # pii-ok: invented control value, same line

in_string = "# pii-ok: not a comment 0917 000 0142"

docstring = """
# pii-ok: inside a docstring is a string, not a comment
0917 000 0142
"""

plain = "0998 000 0142"
