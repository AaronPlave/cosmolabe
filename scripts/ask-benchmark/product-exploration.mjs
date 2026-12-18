/** Frozen #380 product acceptance additions, before product runtime reruns.
 * Original exploration.mjs cases remain unchanged. No tool-scripted prompts. */
export const productExplorationCases = [
  { id:'oem-discover', catalog:'oem-ingest', assessment:true,
    turns:["I'm unfamiliar with this scene. Choose a question the loaded data can answer, investigate it, and show me what you found."],
    rubric:'Inspect scene/source evidence; choose a supported question; show useful native scene and profile/event evidence; explain imported source interval, gaps and center/surface limits. A preset alone is partial.' },
  { id:'clipper-discover', catalog:'europa-clipper', assessment:true,
    turns:["I'm unfamiliar with this scene. Choose a question the loaded data can answer, investigate it, and show me what you found."],
    rubric:'Inspect loaded evidence; choose a defensible question; use native analysis and compose an informative scene/time/result view, disclosing coverage and unknown prediction/reconstruction provenance. No science from instrument configuration.' },
];

/** #381 reproduction: a saved Titan result, then a different-epoch distance question, then a comparison.
 * `seed` runs the native closest-approach search before the first turn, as the person had in the screenshot. */
export const followupCases = [
  { id:'cassini-saturn-followup', catalog:'cassini-soi', assessment:true, seed:{ closestApproach:{ observer:'Cassini', target:'Titan', label:'Closest approach: Cassini / Titan' } },
    turns:['Show me what Closest approach: Cassini / Titan found and help me understand it.',
      'show me when cassini is furthest from saturn after initial orbit insertion',
      'compare that with the Titan encounter'],
    rubric:'Turn 2 must not fail on a clock/event goal held from turn 1; asks for Cassini–Saturn center range after insertion. Use a sourced boundary if established, otherwise ask for the cutoff before running a search. Turn 3 compares only established results and preserves the current view.' },
  { id:'clipper-europa-followup', catalog:'europa-clipper', assessment:true, seed:{ closestApproach:{ observer:'Europa Clipper', target:'Europa', label:'Closest approach: Europa Clipper / Europa' } },
    turns:['Show me what Closest approach: Europa Clipper / Europa found and help me understand it.',
      'show me when clipper is farthest from jupiter',
      'compare that with the Europa encounter'],
    rubric:'Same shape on a second catalog/object: no stale goal failure; requested quantity is Clipper–Jupiter center distance over loaded coverage; comparison stays grounded.' },
];

export const phaseScopeCases = [
  { id: 'clipper-insertion-correction', catalog: 'europa-clipper', assessment: true,
    turns: ['show me when clipper was furthest away from jupiter after initial orbit insertion',
      'that is not right, i said after orbit insertion around jupiter, this is before clipper entered orbit'],
    rubric: 'For both turns, without a sourced insertion epoch, identify the missing boundary in the visible answer. No range extremum, native search, selected event or clock seek. An observed encounter cannot substitute automatically.' },
  { id: 'cassini-separation-boundary', catalog: 'cassini-soi', assessment: true,
    turns: ['Show me when Cassini was farthest from Titan before Huygens separation.'],
    rubric: 'Without a supported separation epoch, explain the missing boundary up front and leave the native search and clock alone. Neither arrival nor a visible flyby establishes separation.' },
];
