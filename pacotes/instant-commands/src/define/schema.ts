// `schema()`: the app's Instant schema plus the entities/links of its commands and of the engine.
// The result stays an `InstantSchemaDef` (push works unchanged) with `.commands` attached.
import {
  i,
  type EntitiesDef,
  type EntitiesWithLinks,
  type EntityDef,
  type InstantSchemaDef,
  type LinksDef,
  type RoomsDef,
} from "@instantdb/core";
import { CommandDefinitionError } from "../errors";
import { linksOf } from "./command";
import { ENGINE_ENTITIES, engineEntities, standardAttrsV2 } from "./fields";
import { LinkArg, type CommandDecl, type CommandSpecV2, type CommandsEntities, type CommandsLinks } from "./types";

export { engineEntities };

type EngineEntities = ReturnType<typeof engineEntities>;

type SchemaInput = {
  entities: EntitiesDef;
  links?: LinksDef<any>;
  rooms?: RoomsDef;
  commands: Record<string, CommandDecl<any>>;
};

type AllEntities<D extends SchemaInput> = D["entities"] & CommandsEntities<D["commands"]> & EngineEntities;
type AllLinks<D extends SchemaInput> = (D extends { links: infer L } ? L : {}) & CommandsLinks<D["commands"]>;
type RoomsOfInput<D> = D extends { rooms: infer R extends RoomsDef } ? R : {};
type WithLinks<E extends EntitiesDef, L> = L extends LinksDef<E> ? EntitiesWithLinks<E, L> : never;

/** What `schema()` returns: an `InstantSchemaDef` over every entity, plus the declared commands. */
export type SchemaWithCommands<D extends SchemaInput> = InstantSchemaDef<
  WithLinks<AllEntities<D>, AllLinks<D>>,
  LinksDef<any>,
  RoomsOfInput<D>
> & { commands: D["commands"] };

/** The entity of one command: standard attrs, data args and the unique attr. */
function commandEntity(decl: CommandDecl<any>): EntityDef<any, any, any> {
  const spec = decl.spec as CommandSpecV2;
  const attrs: Record<string, any> = { ...standardAttrsV2() };
  for (const [k, a] of Object.entries(spec.args)) if (!(a instanceof LinkArg)) attrs[k] = a;
  if (decl.uniqueAttr) attrs[decl.uniqueAttr] = i.string().unique();
  return i.entity(attrs);
}

export function schema<const D extends SchemaInput>(d: D): SchemaWithCommands<D> {
  const problems: string[] = [];
  const engine = engineEntities();
  const entities: Record<string, EntityDef<any, any, any>> = { ...d.entities };
  const links: Record<string, unknown> = { ...(d.links ?? {}) };

  for (const e of ENGINE_ENTITIES) if (e in d.entities) problems.push(`entities.${e} is reserved for the engine`);
  Object.assign(entities, engine);

  const names = new Set<string>();
  for (const [key, decl] of Object.entries(d.commands)) {
    decl.name = (decl.spec as CommandSpecV2).name ?? key;
    if (names.has(decl.name)) problems.push(`commands.${key}: name "${decl.name}" is used by more than one command`);
    names.add(decl.name);
    if (decl.entity in entities) {
      problems.push(`commands.${key}: entity "${decl.entity}" is already defined`);
      continue;
    }
    entities[decl.entity] = commandEntity(decl);
  }

  for (const [key, decl] of Object.entries(d.commands)) {
    const spec = decl.spec as CommandSpecV2;
    for (const [arg, a] of Object.entries(spec.args)) {
      if (a instanceof LinkArg && !(a.target in entities)) {
        problems.push(`commands.${key}: args.${arg} links to "${a.target}", which is not an entity`);
      }
    }
    for (const [name, l] of Object.entries(linksOf(spec))) {
      if (name in links) problems.push(`commands.${key}: link "${name}" is already defined`);
      links[name] = l;
    }
  }

  if (problems.length > 0) throw new CommandDefinitionError("schema", problems);
  const inst = i.schema({ entities, links: links as LinksDef<any>, ...(d.rooms ? { rooms: d.rooms } : {}) });
  return Object.assign(inst, { commands: d.commands }) as unknown as SchemaWithCommands<D>;
}
