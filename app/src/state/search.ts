import { create } from 'zustand';

interface SearchState {
  query: string;
  setQuery: (query: string) => void;
  clear: () => void;
}

export const useGlobalSearch = create<SearchState>()((set) => ({
  query: '',
  setQuery: (query) => set({ query }),
  clear: () => set({ query: '' }),
}));
