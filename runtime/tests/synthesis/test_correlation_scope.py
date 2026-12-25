"""T-062 (carry C1-10): aggressive correlation embeds classes and documentation only."""

from benny.synthesis.correlation import scope_symbol_types

PRESENT = ["File", "Class", "Interface", "Function", "Variable"]


def test_default_scope_is_class_and_documentation():
    assert scope_symbol_types(PRESENT, env={}) == ["Class", "Documentation"]


def test_scope_override_and_star():
    assert scope_symbol_types(PRESENT, env={"BENNY_CORRELATION_TYPES": "Function"}) == ["Function"]
    assert scope_symbol_types(PRESENT, env={"BENNY_CORRELATION_TYPES": "*"}) == PRESENT


def test_scope_never_invents_a_code_type():
    assert scope_symbol_types(["File"], env={"BENNY_CORRELATION_TYPES": "Class"}) == []
