# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 DSH Mobile Agent contributors

"""Real ontology validation for the evaluation direction hooks.

Third-party stack: LinkML (schema -> SHACL generation) + rdflib (RDF graph) +
pySHACL (constraint validation). No hand-written substitution is used here:
the RDF graph is built from instances supplied by the Node evaluation harness,
validated against the SHACL file generated from
scripts/eval/oss/schema/personal-agent.yaml, and queried with SPARQL.

Usage: python ontology_check.py <input.json>
Stdout: one JSON object. Exit code 0 when the check ran (ok field tells result).
"""
import json
import sys
from pathlib import Path

from rdflib import Graph, Literal, Namespace, RDF, URIRef
from rdflib.namespace import XSD
import pyshacl

DSH = Namespace("https://dsh-mobile-agent.local/ontology#")
SH = Namespace("http://www.w3.org/ns/shacl#")
ROOT = Path(__file__).resolve().parent.parent
SHAPES = ROOT / "schema" / "personal-agent.shacl.ttl"

PREFIXES = {"dsh": DSH, "xsd": XSD, "rdf": RDF}

# class -> {slot: (datatype, literal_type)}
LITERALS = {
    "EventEnvelope": {"eventType": "string", "privacyClass": "string", "payloadJson": "string", "eventTitle": "string"},
    "Rule": {"ruleId": "string", "ruleVersion": "integer", "ruleMode": "string", "triggerJson": "string", "actionJson": "string"},
    "Skill": {"skillId": "string", "skillStatus": "string", "packageName": "string", "pageFingerprint": "string"},
    "RunRecord": {"runId": "string", "runStatus": "string", "runPassed": "boolean"},
}
KEY_FIELD = {"EventEnvelope": "eventTitle", "Rule": "ruleId", "Skill": "skillId", "RunRecord": "runId"}


def add_instance(graph: Graph, cls: str, index: int, inst: dict) -> None:
    node = URIRef(f"{DSH}instance/{cls}/{index}")
    graph.add((node, RDF.type, DSH[cls]))
    for slot, kind in LITERALS[cls].items():
        if slot not in inst or inst[slot] is None:
            continue
        value = inst[slot]
        if kind == "boolean":
            graph.add((node, DSH[slot], Literal(bool(value), datatype=XSD.boolean)))
        elif kind == "integer":
            graph.add((node, DSH[slot], Literal(int(value), datatype=XSD.integer)))
        else:
            graph.add((node, DSH[slot], Literal(str(value))))


def build(instances: dict) -> Graph:
    graph = Graph()
    for prefix, ns in PREFIXES.items():
        graph.bind(prefix, ns)
    for cls, rows in instances.items():
        for index, inst in enumerate(rows):
            add_instance(graph, cls, index, inst)
    return graph


def copy_instances(instances: dict) -> dict:
    """Deep-ish copy of the instance dict so each mutation stays isolated."""
    return {k: [dict(row) for row in rows] for k, rows in instances.items()}


def constraint_components(report_graph) -> list:
    """Which SHACL constraint components actually fired (evidence the rejection reason)."""
    comps = {str(o).rsplit("#", 1)[-1] for _, _, o in report_graph.triples((None, SH.sourceConstraintComponent, None))}
    return sorted(comps)


def mutate_missing_required(instances: dict):
    events = instances.get("EventEnvelope") or []
    if not events:
        return None
    events[0].pop("eventType", None)  # dsh:eventType has sh:minCount 1
    return instances


def mutate_bad_enum(instances: dict):
    events = instances.get("EventEnvelope") or []
    if not events:
        return None
    events[0]["privacyClass"] = "topsecret"  # outside PrivacyClass sh:in list
    return instances


def mutate_bad_datatype(instances: dict):
    rules = instances.get("Rule") or []
    if not rules:
        return None
    # add_instance coerces integer slots via int(value); that would raise on
    # "not-an-integer", so bypass it: build normally, then swap the triple for
    # a raw xsd:string literal (violates sh:datatype xsd:integer on ruleVersion).
    graph = build(instances)
    node = next(iter(graph.subjects(RDF.type, DSH["Rule"])), None)
    if node is None:
        return None
    graph.remove((node, DSH.ruleVersion, None))
    graph.add((node, DSH.ruleVersion, Literal("not-an-integer")))
    return graph


def mutate_extra_property(instances: dict):
    skills = instances.get("Skill") or []
    if not skills:
        return None
    graph = build(instances)
    node = next(iter(graph.subjects(RDF.type, DSH["Skill"])), None)
    if node is None:
        return None
    graph.add((node, DSH.extraProp, Literal("undeclared")))  # sh:closed shape must reject
    return graph


NEGATIVE_CASES = {
    "missingRequired": mutate_missing_required,
    "badEnum": mutate_bad_enum,
    "badDatatype": mutate_bad_datatype,
    "extraPropertyClosedWorld": mutate_extra_property,
}

def run_negative_case(shapes: Graph, instances: dict, mutate):
    """Run one negative control. mutate receives a private copy of instances and
    returns either a mutated instances dict (graph gets rebuilt) or a pre-built
    Graph (when the mutation must bypass add_instance coercion), or None when
    there is no data to mutate (recorded as skipped, never as a pass).

    Returns (rejected, skipped, components). Each control validates its own
    graph, so mutations never pollute each other or the main graph.
    """
    mutated = mutate(copy_instances(instances))
    if mutated is None:
        return False, True, []
    neg_graph = mutated if isinstance(mutated, Graph) else build(mutated)
    neg_conforms, neg_report, _ = pyshacl.validate(
        neg_graph, shacl_graph=shapes, advanced=True, inference="rdfs", meta_shacl=False, allow_warnings=True,
    )
    return neg_conforms is False, False, constraint_components(neg_report)


def main() -> int:
    payload = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    instances = payload.get("instances", {})
    shapes = Graph().parse(SHAPES, format="turtle")
    graph = build(instances)

    conforms, _, report_text = pyshacl.validate(
        graph, shacl_graph=shapes, advanced=True, inference="rdfs", meta_shacl=False, allow_warnings=True,
    )

    # Negative controls: four independent mutations, each on its own data copy /
    # graph, each expected to be rejected by the generated SHACL constraints.
    negatives = {}
    negatives_skipped = []
    negative_details = {}
    for name, mutate in NEGATIVE_CASES.items():
        rejected, skipped, comps = run_negative_case(shapes, instances, mutate)
        negatives[name] = rejected
        negative_details[name] = {"rejected": rejected, "skipped": skipped, "components": comps}
        if skipped:
            negatives_skipped.append(name)
    neg_rejected = all(negatives.values())

    rows = {}
    for var in ("EventEnvelope", "Rule", "Skill", "RunRecord"):
        query = f"SELECT (COUNT(?x) AS ?n) WHERE {{ ?x a dsh:{var} . }}"
        rows[var] = int(next(iter(graph.query(query, initNs=PREFIXES)))[0].toPython()) if list(graph.query(query, initNs=PREFIXES)) else 0
    shadow_query = "SELECT (COUNT(?r) AS ?n) WHERE { ?r a dsh:Rule ; dsh:ruleMode \"shadow\" . }"
    shadow_rows = list(graph.query(shadow_query, initNs=PREFIXES))
    shadow_count = int(shadow_rows[0][0].toPython()) if shadow_rows else 0

    expected_total = payload.get("expectedInstances", sum(rows.values()))
    instance_total = sum(rows.values())
    # neg_rejected == all(negatives.values()); a skipped control sets its entry
    # to False, so ok honestly fails when there was no data to falsify.
    ok = bool(conforms) and neg_rejected and instance_total == expected_total and instance_total > 0
    print(json.dumps({
        "ok": ok,
        "tools": {"rdflib": getattr(__import__("rdflib"), "__version__", "?"), "pyshacl": getattr(pyshacl, "__version__", "?")},
        "shaclShapeShapes": len(list(shapes.subjects(RDF.type, None))),
        "shaclTriples": len(shapes),
        "graphTriples": len(graph),
        "conforms": bool(conforms),
        # negatives: true = that bad-data case was actually rejected by SHACL.
        # negativeRejected kept as the all-pass boolean for backward compatibility.
        "negatives": negatives,
        "negativesSkipped": negatives_skipped,
        "negativeDetails": negative_details,
        "negativeRejected": neg_rejected,
        "instancesByClass": rows,
        "shadowRuleInstances": shadow_count,
        "report": (str(report_text) if not conforms else "")[:800],
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
