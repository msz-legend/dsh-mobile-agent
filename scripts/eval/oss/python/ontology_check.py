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


def main() -> int:
    payload = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    instances = payload.get("instances", {})
    shapes = Graph().parse(SHAPES, format="turtle")
    graph = build(instances)

    conforms, _, report_text = pyshacl.validate(
        graph, shacl_graph=shapes, advanced=True, inference="rdfs", meta_shacl=False, allow_warnings=True,
    )

    # Negative control: drop a required field from a copy of the first EventEnvelope.
    negative_instances = {k: [dict(row) for row in rows] for k, rows in instances.items()}
    events = negative_instances.get("EventEnvelope") or []
    neg_rejected = False
    if events:
        events[0].pop("eventType", None)
        neg_graph = build(negative_instances)
        neg_conforms, _, _ = pyshacl.validate(
            neg_graph, shacl_graph=shapes, advanced=True, inference="rdfs", meta_shacl=False, allow_warnings=True,
        )
        neg_rejected = neg_conforms is False

    rows = {}
    for var in ("EventEnvelope", "Rule", "Skill", "RunRecord"):
        query = f"SELECT (COUNT(?x) AS ?n) WHERE {{ ?x a dsh:{var} . }}"
        rows[var] = int(next(iter(graph.query(query, initNs=PREFIXES)))[0].toPython()) if list(graph.query(query, initNs=PREFIXES)) else 0
    shadow_query = "SELECT (COUNT(?r) AS ?n) WHERE { ?r a dsh:Rule ; dsh:ruleMode \"shadow\" . }"
    shadow_rows = list(graph.query(shadow_query, initNs=PREFIXES))
    shadow_count = int(shadow_rows[0][0].toPython()) if shadow_rows else 0

    expected_total = payload.get("expectedInstances", sum(rows.values()))
    instance_total = sum(rows.values())
    ok = bool(conforms) and neg_rejected and instance_total == expected_total and instance_total > 0
    print(json.dumps({
        "ok": ok,
        "tools": {"rdflib": getattr(__import__("rdflib"), "__version__", "?"), "pyshacl": getattr(pyshacl, "__version__", "?")},
        "shaclShapeShapes": len(list(shapes.subjects(RDF.type, None))),
        "shaclTriples": len(shapes),
        "graphTriples": len(graph),
        "conforms": bool(conforms),
        "negativeRejected": neg_rejected,
        "instancesByClass": rows,
        "shadowRuleInstances": shadow_count,
        "report": (str(report_text) if not conforms else "")[:800],
    }, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
