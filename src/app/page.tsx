import DoorConsole from "@/components/YataCommandConsole";

export const metadata={
  title:"YATA-MIRROR | Closed-door presence and bearing",
  description:"Check one door with a synchronized acoustic and visual scan powered by GPT-6.3-Astra."
};

export default function Page(){
  return <DoorConsole/>;
}
