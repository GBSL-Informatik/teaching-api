const isListOfIds = (ids: unknown): ids is string[] => {
    return Array.isArray(ids) && ids.every((id) => typeof id === 'string');
};

export default isListOfIds;
