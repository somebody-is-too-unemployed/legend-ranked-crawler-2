// Opener / strategy names exactly as the bot's /wararmies gives them (copied from coc-army-bot src/commands/wararmies.js and legendstats.js).
// Loaded after stats.js: it overrides only the names, everything else stays the website's. sync-site never touches this file.
(function () {
function capitalizeWords(str) {
  if (!str) return '';
  return str.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

function isFarmingArmy(parsedArmy, townHall) {
  if (!parsedArmy || !parsedArmy.troops) return false;
  const troops = parsedArmy.troops;
  let total = 0, sneaky = 0, valk = 0, superBarbCount = 0, electroDragonCount = 0;
  troops.forEach(t => {
    const space = TROOP_HOUSING[t.name] || 1;
    const weight = (t.count || 0) * space;
    total += weight;
    if (t.name === 'Sneaky Goblin') sneaky += weight;
    if (t.name === 'Valkyrie') valk += weight;
    if (t.name === 'Super Barbarian') superBarbCount += (t.count || 0);
    if (t.name === 'Electro Dragon') electroDragonCount += (t.count || 0);
  });
  if (superBarbCount > 30) return true;
  if (townHall >= 16 && electroDragonCount > 5) return true;
  if (total === 0) return false;
  return (sneaky / total > 0.65) || (valk / total > 0.75);
}

function isMassEDragArmy(parsedArmy, townHall) {
  if (!parsedArmy || !parsedArmy.troops || !(townHall >= 16)) return false;
  let electroDragons = 0, superBarbs = 0;
  parsedArmy.troops.forEach(t => {
    if (t.name === 'Electro Dragon') electroDragons += (t.count || 0);
    if (t.name === 'Super Barbarian') superBarbs += (t.count || 0);
  });
  return electroDragons > 5 && superBarbs <= 30;
}

function isDukeFangReviveSpam(army) {
  const duke = (army.heroes || []).find(h => h.name === 'Dragon Duke');
  const revives = [...(army.spells || []), ...(army.ccSpells || [])].reduce((n, s) => (s.name === 'Revive' ? n + (s.count || 0) : n), 0);
  return !!duke && duke.pet === 'Phoenix' && [duke.equip1, duke.equip2].includes('Electro Fangs') && revives >= 3;
}

function deduceStrategyName(army, townHall) {
  if (!army) return { strategy: 'Unknown Build', opener: 'Spam Opener' };

  const troopsMain = army.troops || [];
  const troops  = new Set(troopsMain.map(t => t.name));
  const spells  = new Set((army.spells || []).map(s => s.name));
  const heroes  = new Set((army.heroes || []).map(h => h.name));

  // Includes spells parked in the clan castle, not just the main spell
  // factory — a common trick for Duke/RC Charge is to stash an extra
  // Invisibility in the CC, and that should count the same as one carried
  // in the main army when checking charge thresholds.
  const spellCount  = (name) => {
    const mainCount = (army.spells || []).find(s => s.name === name)?.count || 0;
    const ccCount = (army.ccSpells || []).find(s => s.name === name)?.count || 0;
    return mainCount + ccCount;
  };
  const invisCount  = spellCount('Invisibility');
  const totemCount  = spellCount('Totem');
  const eqCount     = spellCount('Earthquake');
  const lightningCount = spellCount('Lightning');
  const cloneCount  = spellCount('Clone');
  // Counts spells (main + clan castle) whose name matches a pattern, so a slightly
  // different in-data name ("Ice Block" / "Ice Block Spell") still counts.
  const spellMatchCount = (re) => [...(army.spells || []), ...(army.ccSpells || [])]
    .filter(sp => re.test(sp.name || ''))
    .reduce((n, sp) => n + (sp.count || 1), 0);
  const iceBlockCount = spellMatchCount(/ice block/i);

  if (isFarmingArmy(army, townHall)) {
    if (isMassEDragArmy(army, townHall) && isDukeFangReviveSpam(army)) return { strategy: 'Duke Fang Revive Spam + E-Drags', opener: 'Duke Fang Revive Spam' };
    return { strategy: isMassEDragArmy(army, townHall) ? 'E-Drags' : 'Farming Army', opener: 'Spam Opener' };
  }

  const throwerCount = troopsMain.find(t => t.name === 'Thrower')?.count || 0;
  const dragonRiderCount = troopsMain.find(t => t.name === 'Dragon Rider')?.count || 0;
  const dragonCount = troopsMain.find(t => t.name === 'Dragon')?.count || 0;
  const electroDragonCount = troopsMain.find(t => t.name === 'Electro Dragon')?.count || 0;
  const rootRiderCount = troopsMain.find(t => t.name === 'Root Rider')?.count || 0;
  const rocketBalloonCount = troopsMain.find(t => t.name === 'Rocket Balloon')?.count || 0;
  const superMinionCount = troopsMain.find(t => t.name === 'Super Minion')?.count || 0;
  const balloonCount = troopsMain.find(t => t.name === 'Balloon' || t.name === 'Rocket Balloon')?.count || 0;
  const superYetiCount = troopsMain.find(t => t.name === 'Super Yeti')?.count || 0;
  const superWitchCount = troopsMain.find(t => t.name === 'Super Witch')?.count || 0;
  const superDragonCount = troopsMain.find(t => t.name === 'Super Dragon')?.count || 0;
  // Squads are expanded into their real troops before classifying: 1 P.E.K.K.A Titan Squad = 1 P.E.K.K.A + 1 Electro Titan.
  const pekkaTitanSquads = Math.min(troopsMain.find(t => t.name === 'P.E.K.K.A')?.count || 0, troopsMain.find(t => t.name === 'Electro Titan')?.count || 0);
  // Dragon Riders core: 6+ Dragon Riders with only 1-2 Dragons. Hydra: at least 4 Dragons and 4 Dragon Riders.
  const isDragonRidersCore = dragonRiderCount >= 6 && dragonCount >= 1 && dragonCount <= 2;
  const isHydraCore = dragonCount >= 4 && dragonRiderCount >= 4;
  const lavaHoundCount = troopsMain.reduce((sum, t) => (t.name === 'Lava Hound' || t.name === 'Ice Hound') ? sum + (t.count || 0) : sum, 0);

  let queen = (army.heroes || []).find(h => h.name === 'Archer Queen');
  const rc = (army.heroes || []).find(h => h.name === 'Royal Champion');
  const duke = (army.heroes || []).find(h => h.name === 'Dragon Duke');
  const king = (army.heroes || []).find(h => h.name === 'Barbarian King');

  if (!queen) {
    const queenEquip = ['Giant Arrow', 'Monolith Arrow', 'Healer Puppet', 'Invisibility Vial', 'Archer Puppet', 'Frozen Arrow'];
    for (const h of (army.heroes || [])) {
      if ((h.equip1 && queenEquip.includes(h.equip1)) || (h.equip2 && queenEquip.includes(h.equip2))) {
        queen = h;
        if (h.name !== 'Archer Queen') h.name = 'Archer Queen';
        break;
      }
    }
  }

  const rcPet = rc?.pet || null;
  const dukePet = duke?.pet || null;

  const heroGear = (hero) => new Set([hero?.equip1, hero?.equip2].filter(Boolean));
  const allGear = new Set();
  (army.heroes || []).forEach(h => {
    if (h.equip1) allGear.add(h.equip1);
    if (h.equip2) allGear.add(h.equip2);
  });
  const dukeGear = heroGear(duke);
  const kingGear = heroGear(king);
  const queenGear = heroGear(queen);

  const ccTroops = new Set((army.ccTroops || []).map(t => t.name));
  const siegeMachines = new Set((army.siege || []).map(s => s.name));
  const hasBattleBlimp = siegeMachines.has('Battle Blimp');
  const hasSuperWizardCC = ccTroops.has('Super Wizard');
  const hasSuperArcherCC = ccTroops.has('Super Archer');
  const hasSuperYetiCC = ccTroops.has('Super Yeti');

  // Troop with the most housing space inside the Battle Blimp (i.e. among
  // the CC troops it carries) — used as a generic fallback opener name
  // below whenever the Blimp is present but none of the more specific
  // named CC-troop combos (Super Archer/Super Wizard Blizzard, Super Yeti
  // Clone Blimp, etc.) matched.
  let maxBlimpTroop = null;
  let maxBlimpHousing = 0;
  (army.ccTroops || []).forEach(t => {
    const space = TROOP_HOUSING[t.name] || 1;
    const totalSpace = (t.count || 0) * space;
    if (totalSpace > maxBlimpHousing) {
      maxBlimpHousing = totalSpace;
      maxBlimpTroop = t.name;
    }
  });

  // King Charge (Blizzard Axe): Barbarian King with the Blizzard Axe and the Angry Jelly pet. Nothing else is required
  // (no Stick Horse, no minimum Invisibility count).
  const hasKingCharge = !!(king && king.pet === 'Angry Jelly' && kingGear.has('Blizzard Axe'));
  // Monolith Arrow on the queen, paired with one of the three pets that
  // support a Queen Charge (Unicorn, Greedy Raven, Angry Jelly) — no longer
  // locked to Angry Jelly specifically.
  const hasQueenCharge = queen && queenGear.has('Monolith Arrow') && ['Unicorn', 'Greedy Raven', 'Angry Jelly'].includes(queen.pet);
  // 2+ invis (not >4) — a typical charge army carries 2-4 Invisibility
  // spells, not 5+. The old >4 threshold was inconsistent with the Stun
  // variant and RC Charge Opener below (both use >=2), and was silently
  // missing most real charge armies.
  // RC Charge = a Royal Champion with 4 or more Invisibility spells (main + clan castle); no pet / gear requirement.
  const hasRCCharge = rc && invisCount >= 4;
  const hasDukeCharge = duke && (dukePet === 'Spirit Fox' || dukePet === 'Angry Jelly') && invisCount >= 2;
  // Relaxed variant: Angry Jelly + Electro Fangs on the Duke qualifies as a
  // Duke Charge on its own, without needing the invis-count threshold.
  const hasDukeChargeJelly = duke && dukePet === 'Angry Jelly' && dukeGear.has('Electro Fangs');
  // Spirit Fox + Electro Fangs + Stun Blaster (both Duke epic gear slots used
  // for the stun combo) with 2+ Invisibility spells to cover the charge in.
  const hasDukeChargeStun = duke && dukePet === 'Spirit Fox' && dukeGear.has('Electro Fangs') && dukeGear.has('Stun Blaster') && invisCount >= 2;
  // Now keyed on Warden Fireball rather than Earthquake count — the Duke
  // brings Rocket Backpack + Flame Blower, the Warden brings Fireball.
  const hasDukeBlowerCombo = duke && dukeGear.has('Rocket Backpack') && dukeGear.has('Flame Blower') && allGear.has('Fireball');
  const queenHasGiantArrow = queen && queenGear.has('Giant Arrow');
  // Distinct from hasDukeBlowerCombo above: this doesn't require the Warden's
  // Fireball, just the Duke running both Flame Blower + Rocket Backpack gear
  // together with at least one Earthquake spell in the army, and — to keep it
  // from overlapping with the Giant-Arrow-driven combos below — no Giant
  // Arrow equipped on the queen.
  const hasBlowerBackpackCombo = duke && dukeGear.has('Flame Blower') && dukeGear.has('Rocket Backpack') && eqCount >= 1 && !queenHasGiantArrow;
  // Warden Fireball + Duke Rocket Backpack (no Flame Blower needed here), with
  // no Giant Arrow on the queen (or no queen at all), backed by 2+ Lightning
  // spells instead of Earthquake.
  const hasFireballZapBackpack = allGear.has('Fireball') && dukeGear.has('Rocket Backpack') && (!queen || !queenHasGiantArrow) && lightningCount >= 2;
  // Simpler/broader variant: just Duke Rocket Backpack + at least 1 Lightning
  // spell, no Fireball or queen-gear requirement. Checked after the more
  // specific Fireball+Zap combo above so that stronger match still wins when
  // both would otherwise qualify.
  const hasZapBackpack = duke && dukeGear.has('Rocket Backpack') && lightningCount >= 1;
  // Duke carrying the Revenge Deck with at least 2 Ice Blocks. Any gear whose name contains
  // "revenge" counts. The Rocket Backpack openers above/below take priority over it (see the
  // `!dukeGear.has('Rocket Backpack')` check in the opener chain).
  const hasIceBlockRevenge = duke && [...dukeGear].some(g => /revenge/i.test(String(g))) && iceBlockCount >= 2;
  const isTotemSpam = totemCount > 8;

  // CC-troop + invis "blimp" openers — all three require Battle Blimp as the siege machine.
  const isSuperArcherWizardBlimp = hasSuperWizardCC && hasSuperArcherCC && hasBattleBlimp;
  const isBlizzard = hasSuperWizardCC && !hasSuperArcherCC && invisCount > 4 && hasBattleBlimp;
  const isSuperArcherBlimp = hasSuperArcherCC && !hasSuperWizardCC && invisCount >= 4 && hasBattleBlimp;

  let openerName = 'Spam Opener';

  if (isTotemSpam) openerName = 'Spam';
  else if (hasDukeBlowerCombo && queenHasGiantArrow) openerName = 'Fireball + Backpack Arrow (Blower)';
  else if (hasDukeBlowerCombo) openerName = 'Fireball + Backpack Blower';
  else if (hasBlowerBackpackCombo) openerName = 'Blower Backpack';
  else if (hasFireballZapBackpack) openerName = 'Fireball + Zap Backpack';
  else if (hasZapBackpack) openerName = 'Zap Backpack';
  else if (hasIceBlockRevenge && !dukeGear.has('Rocket Backpack')) openerName = 'Ice Block Revenge Deck';
  else if (hasKingCharge) openerName = 'King Charge (Blizzard Axe)';
  else if (hasQueenCharge) openerName = 'Queen Charge';
  else if (hasRCCharge) openerName = 'RC Charge';
  else if (isSuperArcherWizardBlimp) openerName = 'Super Archer + Super Wizard Blimp';
  else if (isBlizzard) openerName = 'Blizzard';
  else if (isSuperArcherBlimp) openerName = 'Super Archer Blimp';
  else if (hasDukeChargeStun) openerName = 'Duke Charge (Stun)';
  else if (hasDukeCharge && allGear.has('Rocket Backpack')) openerName = 'Duke Backpack Snapping';
  else if (hasDukeCharge) openerName = 'Duke Charge Opener';
  else if (hasDukeChargeJelly) openerName = 'Duke Charge (Jelly)';
  else if (dukeGear.has('Rocket Backpack') && queenHasGiantArrow && allGear.has('Fireball') && eqCount >= 2) openerName = 'Rocket Backpack + Arrow, Fireball';
  else if (dukeGear.has('Rocket Backpack') && queenGear.has('Giant Arrow') && eqCount >= 2) openerName = 'Backpack Arrow Combo';
  else if (allGear.has('Fireball') && eqCount >= 2) openerName = 'Warden Fireball Opener';
  else if (troops.has('Root Rider') && heroes.has('Royal Champion') && invisCount >= 2) openerName = 'RC Charge Opener';

  let mainCore = 'Mixed Army Smash';

  const supportTroops = new Set(['Healer', 'Baby Dragon', 'Drop Ship']);
  let maxHousingTroop = null;
  let maxHousing = 0;

  troopsMain.forEach(t => {
    if (supportTroops.has(t.name)) return;
    const space = TROOP_HOUSING[t.name] || 1;
    const totalSpace = (t.count || 0) * space;
    if (totalSpace > maxHousing) {
      maxHousing = totalSpace;
      maxHousingTroop = t.name;
    }
  });

  if (troops.has('Super Bowler')) mainCore = 'Super Bowler Smash';
  else if (throwerCount > 8) mainCore = 'Throwers';
  else if (allGear.has('Fireball') && superMinionCount >= 4 && rocketBalloonCount >= 4) mainCore = 'Super Minions + Rocket Balloons (Norman)';
  else if (allGear.has('Fireball') && rocketBalloonCount >= 15) mainCore = 'Fireball Rocketballoons';
  else if (allGear.has('Fireball') && troops.has('Rocket Balloon')) mainCore = 'Rocket Balloon Snipe';
  else if (rootRiderCount >= 3) mainCore = 'Root Riders';
  else if ((hasDukeCharge || hasDukeChargeJelly) && isDragonRidersCore) mainCore = 'Dragon Riders';
  else if ((hasDukeCharge || hasDukeChargeJelly) && troops.has('Hog Rider') && troops.has('Miner')) mainCore = 'Duke Charge Hybrid';
  else if (throwerCount >= 7) mainCore = 'Thrower Totem Spam';
  else if (troops.has('Meteor Golem')) mainCore = 'Meteor Golem Smash';
  else if (troops.has('Hog Rider') && troops.has('Miner')) mainCore = 'Queen Charge Hybrid';
  else if (electroDragonCount >= 6) mainCore = 'Mass E-Drag Chain Spam';
  else if (superDragonCount > 5) mainCore = 'Super Dragon Smash';
  else if (pekkaTitanSquads >= 3) mainCore = 'Pekka Titan Smash'; // 3+ P.E.K.K.A + Electro Titan pairs (was > 3: 3-squad builds fell through to Electro Titan Smash / P.E.K.K.A Smash)
  else if (isHydraCore) mainCore = 'Hydra Air Smash';
  else if (isDragonRidersCore) mainCore = 'Dragon Riders';
  else if (superWitchCount >= 3) mainCore = 'Super Witch Smash';
  // 2+ P.E.K.K.A + Electro Titan pairs whose housing outweighs the Super Yetis stay Pekka Titan Smash. Without this, a 2-squad build that
  // carries a Super Yeti or two fell into 'Super Yeti Revive' below (it fires for ANY Super Yeti) and the Group Stats / rank panels filed it as Super Yetis.
  else if (pekkaTitanSquads >= 2 && pekkaTitanSquads * ((TROOP_HOUSING['P.E.K.K.A'] || 25) + (TROOP_HOUSING['Electro Titan'] || 32)) > superYetiCount * (TROOP_HOUSING['Super Yeti'] || 35)) mainCore = 'Pekka Titan Smash';
  else if (superYetiCount >= 5) mainCore = 'Super Yeti Revive';
  else if (troops.has('Super Yeti')) mainCore = 'Super Yeti Revive';
  else if (balloonCount >= 18 && lavaHoundCount >= 2) mainCore = 'LaLo Precision Dive';
  else if (troops.has('Lava Hound') || troops.has('Ice Hound')) mainCore = 'LaLo Precision Dive';
  else if (maxHousingTroop) mainCore = `${maxHousingTroop} Smash`;

  // Hydra + Duke Rocket Backpack + Queen Giant Arrow with no Earthquakes: an air-defense snipe.
  // Only replaces the fallback, so every more specific opener above (Zap Backpack, Queen/Duke
  // Charge, Totem 'Spam', ...) still wins. Needs mainCore, so it is decided here, not in the chain.
  if (openerName === 'Spam Opener' && mainCore === 'Hydra Air Smash'
      && dukeGear.has('Rocket Backpack') && queenHasGiantArrow && eqCount === 0) {
    openerName = 'Backpack Arrow (Air Def Snipe)';
  }

  // Last resort before plain spam: every other opener (including the Air Def Snipe above) is tried first.
  if (openerName === 'Spam Opener' && isDukeFangReviveSpam(army)) openerName = 'Duke Fang Revive Spam';

  let finalStrategy = mainCore;
  if (isTotemSpam) finalStrategy = `Totem Spam + ${mainCore}`;
  else if (openerName === 'Fireball + Backpack Arrow (Blower)' || openerName === 'Fireball + Backpack Blower') finalStrategy = `${openerName} + ${mainCore}`;
  else if (openerName === 'RC Charge' && allGear.has('Rocket Backpack') && allGear.has('Giant Arrow')) finalStrategy = 'RC Charge Arrow Backpack Root Riders';
  else if (openerName === 'Backpack Arrow Combo' && troops.has('Root Rider')) finalStrategy = 'RC Charge Backpack Arrow Root Riders';
  else if (openerName === 'Warden Fireball Opener' && mainCore === 'Fireball Rocketballoons') finalStrategy = 'Fireball Rocketballoons';
  else if (openerName === 'Backpack Arrow (Air Def Snipe)') finalStrategy = 'Backpack Arrow Hydra (Air Def Snipe)';
  else if (openerName !== 'Spam Opener') finalStrategy = `${openerName} + ${mainCore}`;

  return { strategy: capitalizeWords(finalStrategy), opener: capitalizeWords(openerName) };
}

const OPENER_PARTS = {
  'Spam': [['spell', 'Totem']],
  'Duke Fang Revive Spam': [['equip', 'Electro Fangs'], ['spell', 'Revive']],
  'Fireball + Backpack Arrow (Blower)': [['equip', 'Fireball'], ['equip', 'Rocket Backpack'], ['equip', 'Flame Blower'], ['equip', 'Giant Arrow']],
  'Fireball + Backpack Blower': [['equip', 'Fireball'], ['equip', 'Rocket Backpack'], ['equip', 'Flame Blower']],
  'Blower Backpack': [['equip', 'Flame Blower'], ['equip', 'Rocket Backpack'], ['spell', 'Earthquake']],
  'Fireball + Zap Backpack': [['equip', 'Fireball'], ['equip', 'Rocket Backpack'], ['spell', 'Lightning']],
  'Zap Backpack': [['equip', 'Rocket Backpack'], ['spell', 'Lightning']],
  'Ice Block Revenge Deck': [['equip', '@revenge'], ['spell', 'Ice Block']],
  'Queen Charge': [['equip', 'Monolith Arrow'], ['pet', '@queen']],
  'King Charge (Blizzard Axe)': [['equip', 'Blizzard Axe'], ['pet', 'Angry Jelly']],
  'RC Charge': [['pet', '@rc'], ['equip', 'Electro Boots'], ['spell', 'Invisibility']],
  'Super Archer + Super Wizard Blimp': [['troop', 'Super Archer'], ['troop', 'Super Wizard'], ['troop', 'Battle Blimp']],
  'Blizzard': [['troop', 'Super Wizard'], ['troop', 'Battle Blimp'], ['spell', 'Invisibility']],
  'Super Archer Blimp': [['troop', 'Super Archer'], ['troop', 'Battle Blimp'], ['spell', 'Invisibility']],
  'Duke Charge (Fox)': [['pet', 'Spirit Fox'], ['equip', 'Electro Fangs'], ['spell', 'Invisibility']],
  'Duke Charge (Stun)': [['pet', 'Spirit Fox'], ['equip', 'Electro Fangs'], ['equip', 'Stun Blaster'], ['spell', 'Invisibility']],
  'Duke Backpack Snapping': [['pet', '@duke'], ['equip', 'Rocket Backpack'], ['spell', 'Invisibility']],
  'Duke Charge Opener': [['pet', '@duke'], ['spell', 'Invisibility']],
  'Duke Charge (Jelly)': [['pet', 'Angry Jelly'], ['equip', 'Electro Fangs']],
  'Rocket Backpack + Arrow, Fireball': [['equip', 'Rocket Backpack'], ['equip', 'Giant Arrow'], ['equip', 'Fireball']],
  'Backpack Arrow Combo': [['equip', 'Rocket Backpack'], ['equip', 'Giant Arrow'], ['spell', 'Earthquake']],
  'Backpack Arrow (Air Def Snipe)': [['equip', 'Rocket Backpack'], ['equip', 'Giant Arrow']],
  'Warden Fireball Opener': [['equip', 'Fireball'], ['spell', 'Earthquake']],
  'RC Charge Opener': [['troop', 'Root Rider'], ['spell', 'Invisibility']],
};
const site = globalThis.deduceStrategyName, botNames = deduceStrategyName;
globalThis.deduceStrategyName = function (army, townHall) {
  const s = site(army, townHall), b = botNames(army, townHall);
  return { ...s, strategy: b.strategy, opener: b.opener, openerRaw: b.opener };
};
const table = typeof globalThis.OPENER_PARTS === 'object' ? globalThis.OPENER_PARTS : null;
if (table) for (const [name, parts] of Object.entries(OPENER_PARTS)) table[name] ||= parts;
})();
