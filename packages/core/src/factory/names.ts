/** Names for general workers: one plain, easy word each, all birds, animals, trees, plants or fruit. No word that is also
 *  a person's first name (Robin, Hazel, Ivy), so nobody takes a worker for a teammate, and none that is better known as
 *  a tool, a model or an insult. A name is stored when it is given, so changing this list never renames anyone. */
export const WORKER_NAMES = `
Heron Puffin Pelican Penguin Eagle Osprey Sparrow Magpie Pigeon Parrot Toucan Flamingo Ostrich Peacock Pheasant Quail
Seagull Albatross Kingfisher Woodpecker Blackbird Goldfinch Starling Stork Swan Goose Owl Hawk Condor Sandpiper Lapwing
Egret Ibis Emu Macaw Hummingbird
Otter Badger Walrus Dolphin Whale Seal Panda Koala Kangaroo Wombat Platypus Hedgehog Squirrel Chipmunk Rabbit Hare Lynx
Leopard Jaguar Cheetah Panther Bison Buffalo Moose Elk Reindeer Antelope Gazelle Zebra Giraffe Camel Pony Elephant Rhino
Hippo Meerkat Armadillo Anteater Tapir Yak Lemur Ferret Hamster Gecko Iguana Tortoise Turtle Frog Salamander Lizard
Lobster Crab Squid Octopus Oyster Starfish Seahorse Salmon Trout Tuna Herring Shark Narwhal Manatee Orca Jellyfish
Beetle Cricket Firefly Dragonfly Butterfly Ladybird Bumblebee Grasshopper
Oak Maple Birch Cedar Pine Spruce Beech Walnut Chestnut Redwood Poplar Sycamore Bamboo Palm Larch Baobab Hawthorn
Thistle Bluebell Buttercup Daffodil Tulip Sunflower Lavender Orchid Cactus Lotus Snowdrop Foxglove Dandelion Lilac
Pear Plum Peach Apricot Mango Papaya Lemon Lime Fig Grape Quince Blueberry Cranberry Strawberry Hazelnut Almond Pumpkin
Carrot Radish Turnip Parsnip Spinach Nutmeg Cinnamon Barley
`.trim().split(/\s+/);

/** A name nobody has. The start differs by worker, so two projects rarely have the same names. With every word taken,
 *  the words come round again with a number. */
export function freeName(worker: number, taken: ReadonlySet<string>) {
  for (let round = 1; ; round++)
    for (let i = 0; i < WORKER_NAMES.length; i++) {
      const word = WORKER_NAMES[(worker + i) % WORKER_NAMES.length]!;
      const name = round === 1 ? word : word + " " + round;
      if (!taken.has(name.toLowerCase())) return name;
    }
}
