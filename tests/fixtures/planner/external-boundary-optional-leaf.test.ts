/**
 * Planner contract fixture: OPTIONAL sub-shape leaf whose semantic is an
 * external-entity identifier (`externalBoundary`).
 *
 * The entity is minted outside the API under test (Hub's environments are
 * created in the Hub UI), and nothing in the API produces it. The bare-endpoint
 * fallback in `generateOptionalSubShapeVariants` used to fill such a leaf with
 * a `<sem>_<suffix>` placeholder, which references nothing the server knows:
 * Hub's `createCredential` with `targets[].environmentKey` set to it fails
 * instead of answering 200. The variant must be skipped instead.
 */
import { describe, expect, it } from 'vitest';
import { generateOptionalSubShapeVariants } from '../../../path-analyser/src/scenarioGenerator.ts';
import type { OperationGraph } from '../../../path-analyser/src/types.ts';

function makeGraph(externalEntityIdentifiers?: Set<string>, withEcho = false): OperationGraph {
  return {
    operations: {
      // Echoes environmentKey in its response without owning it (provider: false).
      ...(withEcho
        ? {
            getThing: {
              operationId: 'getThing',
              method: 'GET',
              path: '/things/current',
              requires: { required: [], optional: [] },
              produces: [],
            },
          }
        : {}),
      createThing: {
        operationId: 'createThing',
        method: 'POST',
        path: '/things',
        requires: { required: [], optional: [] },
        produces: [],
        optionalSubShapes: [
          {
            rootPath: 'targets[]',
            leaves: [{ fieldPath: 'targets[].environmentKey', semantic: 'EnvironmentKey' }],
          },
        ],
      },
    },
    producersByType: {},
    responseProducersByType: withEcho ? { EnvironmentKey: ['getThing'] } : undefined,
    externalEntityIdentifiers,
  };
}

describe('planner contracts: optional externalBoundary sub-shape leaf', () => {
  it('emits no variant with a placeholder for an external-entity identifier', () => {
    const variants = generateOptionalSubShapeVariants(
      makeGraph(new Set(['EnvironmentKey'])),
      'createThing',
      { maxVariantsPerEndpoint: 10 },
    );
    expect(variants.scenarios).toEqual([]);
  });

  it('does not chain from a response that only echoes the identifier', () => {
    const variants = generateOptionalSubShapeVariants(
      makeGraph(new Set(['EnvironmentKey']), true),
      'createThing',
      { maxVariantsPerEndpoint: 10 },
    );
    expect(variants.scenarios).toEqual([]);
  });

  it('still emits the placeholder variant for an unclassified semantic', () => {
    // Negative control: the skip is scoped to externalBoundary.
    const variants = generateOptionalSubShapeVariants(makeGraph(), 'createThing', {
      maxVariantsPerEndpoint: 10,
    });
    expect(variants.scenarios.length).toBe(1);
    expect(variants.scenarios[0].bindings?.environmentKeyVar).toMatch(/^environmentKey_/);
  });
});
